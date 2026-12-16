"""
FastAPI service: next-day PM2.5 forecast + health alert.

Run locally:
    uvicorn main:app --reload

Env vars:
    DATA_PATH        Built-in CSV path (default: data/city_day.csv). Missing -> synthetic demo data.
    DEFAULT_CITY     City warmed up at startup (default: Bengaluru)
    ALLOWED_ORIGINS  Comma-separated CORS origins (default: *)
    ADMIN_TOKEN      Enables POST /retrain; callers send header X-API-Key
    MAX_UPLOAD_MB    Upload size cap (default: 10)
    DATASET_TTL_MIN  Idle minutes before an uploaded dataset expires (default: 60)
    MAX_DATASETS     Max uploaded datasets kept in memory (default: 10)
"""

import io
import logging
import os
import re
import sys
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
import pandas as pd
from fastapi import FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

# Ensure local imports work whether run from backend/ or the project root.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from air_quality_forecast import (
    BANDS,
    POLLUTANTS,
    build_features,
    health_alert,
    make_synthetic,
    preprocess,
)

log = logging.getLogger("aqi-api")
logging.basicConfig(level=logging.INFO)

DATA_PATH = Path(os.getenv("DATA_PATH", "data/city_day.csv"))
DEFAULT_CITY = os.getenv("DEFAULT_CITY", "Bengaluru")
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN")
ORIGINS = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
MIN_SAMPLES = 60
MAX_UPLOAD_BYTES = int(float(os.getenv("MAX_UPLOAD_MB", "10")) * 1024 * 1024)
DATASET_TTL_S = int(os.getenv("DATASET_TTL_MIN", "60")) * 60
MAX_DATASETS = int(os.getenv("MAX_DATASETS", "10"))
DEFAULT_ID = "default"
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"


# --------------------------------------------------------------------------- #
# Response schemas
# --------------------------------------------------------------------------- #
class ForecastOut(BaseModel):
    dataset_id: str
    city: str
    forecast_date: str
    predicted_pm25: float
    category: str
    advice: str
    last_observed_date: str
    last_observed_pm25: float
    model_trained_at: str
    data_source: str


class FuturePoint(BaseModel):
    date: str
    predicted_pm25: float
    category: str


class FutureOut(BaseModel):
    city: str
    horizon_days: int
    points: List[FuturePoint]


class HistoryPoint(BaseModel):
    date: str
    pm25: float
    category: str


class HistoryOut(BaseModel):
    city: str
    days: int
    points: List[HistoryPoint]


class ModelScores(BaseModel):
    mae: float
    rmse: float
    r2: float


class MetricsOut(BaseModel):
    city: str
    n_train: int
    n_test: int
    persistence: ModelScores
    random_forest: ModelScores
    category_accuracy: float
    trained_at: str


class BandOut(BaseModel):
    category: str
    upper_limit: Optional[float]
    advice: str


class CitiesOut(BaseModel):
    dataset_id: str
    cities: List[str]
    default_city: str
    data_source: str


class DatasetOut(BaseModel):
    dataset_id: str
    filename: str
    rows: int
    cities: List[str]
    default_city: str
    date_start: str
    date_end: str
    columns_used: List[str]
    expires_in_minutes: int


# --------------------------------------------------------------------------- #
# Data store + model cache
# --------------------------------------------------------------------------- #
ALIASES = {
    "date": "Date", "datetime": "Date", "timestamp": "Date", "day": "Date",
    "city": "City", "location": "City", "station": "City",
    "pm2.5": "PM2.5", "pm25": "PM2.5", "pm2_5": "PM2.5",
    "pm10": "PM10", "no2": "NO2", "so2": "SO2", "co": "CO", "o3": "O3",
}


def normalize_df(df: pd.DataFrame, default_city: str) -> pd.DataFrame:
    """Rename aliased columns, coerce types, collapse to one row per city per day."""
    df = df.rename(columns={c: ALIASES.get(re.sub(r"[\s\-]", "", str(c).lower()), c) for c in df.columns})
    df = df.loc[:, ~df.columns.duplicated()]
    if "Date" not in df.columns:
        raise ValueError("CSV needs a date column (e.g. 'Date').")
    if "PM2.5" not in df.columns:
        raise ValueError("CSV needs a 'PM2.5' column (also accepted: PM25, PM2_5).")

    df["Date"] = pd.to_datetime(df["Date"], errors="coerce")
    df = df.dropna(subset=["Date"])
    if df.empty:
        raise ValueError("No parseable dates in the date column.")
    if "City" not in df.columns:
        df["City"] = default_city
    df["City"] = df["City"].astype(str).str.strip()

    poll = [c for c in POLLUTANTS if c in df.columns]
    for c in poll:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["Date"] = df["Date"].dt.normalize()
    # Several rows per day (e.g. hourly data) -> daily mean.
    return df.groupby(["City", "Date"], as_index=False)[poll].mean()


class DataStore:
    def __init__(self, df: pd.DataFrame, source: str, default_city: str):
        self.df = normalize_df(df, default_city)
        self.source = source
        self.cities = sorted(self.df["City"].unique().tolist())
        self._lower = {c.lower(): c for c in self.cities}

    def resolve(self, name: str) -> Optional[str]:
        return self._lower.get(name.strip().lower())

    def frame(self, city: str) -> pd.DataFrame:
        return self.df[self.df["City"] == city].sort_values("Date").reset_index(drop=True)

    def main_city(self) -> str:
        return self.df["City"].value_counts().idxmax()


@dataclass
class Bundle:
    model: RandomForestRegressor
    feat: pd.DataFrame
    data: pd.DataFrame
    metrics: MetricsOut
    trained_at: str


@dataclass
class Dataset:
    id: str
    store: DataStore
    bundles: Dict[str, Bundle] = field(default_factory=dict)
    last_used: float = field(default_factory=time.time)


_datasets: "OrderedDict[str, Dataset]" = OrderedDict()  # uploaded only; default kept apart
_default: Dataset
_lock = threading.Lock()


def _scores(y, p) -> ModelScores:
    return ModelScores(
        mae=round(float(mean_absolute_error(y, p)), 3),
        rmse=round(float(np.sqrt(mean_squared_error(y, p))), 3),
        r2=round(float(r2_score(y, p)), 4),
    )


def train_bundle(store: DataStore, city: str) -> Bundle:
    data, poll = preprocess(store.frame(city))
    feat = build_features(data, poll)
    labelled = feat.dropna()
    if len(labelled) < MIN_SAMPLES:
        raise ValueError(
            f"Not enough daily data for '{city}': {len(labelled)} usable rows, need at least {MIN_SAMPLES}."
        )

    split = int(len(labelled) * 0.8)
    train, test = labelled.iloc[:split], labelled.iloc[split:]
    X_tr, y_tr = train.drop(columns="target"), train["target"]
    X_te, y_te = test.drop(columns="target"), test["target"]

    # Score on the 80/20 split, then refit on everything for serving.
    scorer = RandomForestRegressor(n_estimators=300, min_samples_leaf=3, n_jobs=-1, random_state=42)
    scorer.fit(X_tr, y_tr)
    pred = scorer.predict(X_te)
    true_cat = np.array([health_alert(v)[0] for v in y_te])
    pred_cat = np.array([health_alert(v)[0] for v in pred])

    model = RandomForestRegressor(n_estimators=300, min_samples_leaf=3, n_jobs=-1, random_state=42)
    model.fit(labelled.drop(columns="target"), labelled["target"])

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    metrics = MetricsOut(
        city=city,
        n_train=len(train),
        n_test=len(test),
        persistence=_scores(y_te, X_te["PM2.5_lag1"]),
        random_forest=_scores(y_te, pred),
        category_accuracy=round(float((true_cat == pred_cat).mean()), 4),
        trained_at=now,
    )
    log.info("Trained %s: RF MAE=%.2f", city, metrics.random_forest.mae)
    return Bundle(model=model, feat=feat, data=data, metrics=metrics, trained_at=now)


def get_bundle(ds: Dataset, city: str, force: bool = False) -> Bundle:
    with _lock:
        if force or city not in ds.bundles:
            ds.bundles[city] = train_bundle(ds.store, city)
        return ds.bundles[city]


def purge_expired():
    now = time.time()
    for k in [k for k, d in _datasets.items() if now - d.last_used > DATASET_TTL_S]:
        _datasets.pop(k, None)
        log.info("Expired dataset %s", k)


def register_dataset(ds: Dataset):
    purge_expired()
    _datasets[ds.id] = ds
    while len(_datasets) > MAX_DATASETS:  # evict least recently used
        _datasets.popitem(last=False)


def get_dataset(dataset_id: Optional[str]) -> Dataset:
    if not dataset_id or dataset_id == DEFAULT_ID:
        return _default
    purge_expired()
    ds = _datasets.get(dataset_id)
    if ds is None:
        raise HTTPException(
            status_code=404,
            detail="Dataset not found or expired. Upload the CSV again via POST /datasets.",
        )
    ds.last_used = time.time()
    _datasets.move_to_end(dataset_id)
    return ds


def resolve_or_404(ds: Dataset, name: Optional[str]) -> str:
    city = ds.store.resolve(name) if name else None
    if city is None and not name:
        city = ds.store.resolve(DEFAULT_CITY) or ds.store.main_city()
    if city is None:
        raise HTTPException(
            status_code=404,
            detail={"error": f"Unknown city '{name}'", "available": ds.store.cities},
        )
    return city


def bundle_or_422(ds: Dataset, city: str, force: bool = False) -> Bundle:
    try:
        return get_bundle(ds, city, force)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


def predict_future(bundle: Bundle, horizon_days: int) -> List[FuturePoint]:
    """
    Iterative (recursive) multi-step forecast.
    Uses the model's 1-day-ahead prediction as the next day's "observed" PM2.5,
    rebuilds lag/rolling/calendar features, and repeats.
    This is an estimate (uncertainty grows with horizon), not a weather-grade AQI forecast.
    """
    work = bundle.data.copy()
    work.index = pd.to_datetime(work.index).normalize()
    work = work.sort_index().asfreq("D")
    poll = [c for c in POLLUTANTS if c in work.columns]
    if "PM2.5" not in poll:
        raise ValueError("PM2.5 column missing for forecast.")

    points: List[FuturePoint] = []
    for _ in range(horizon_days):
        feat = build_features(work, poll)
        x = feat.drop(columns="target").dropna().tail(1)
        if x.empty:
            break
        pred = float(bundle.model.predict(x)[0])
        pred = max(0.0, pred)
        next_date = x.index[0] + pd.Timedelta(days=1)
        cat, _ = health_alert(pred)

        row = {c: np.nan for c in poll}
        row["PM2.5"] = pred
        # Carry forward last known non-PM2.5 pollutant values (best-effort) so lag features stay numeric.
        if len(work) > 0:
            last = work.iloc[-1]
            for c in poll:
                if c != "PM2.5" and pd.notna(last.get(c)):
                    row[c] = float(last[c])
        work.loc[next_date] = row
        work = work.sort_index().asfreq("D")
        for c in poll:
            if c != "PM2.5":
                work[c] = pd.to_numeric(work[c], errors="coerce").ffill().bfill()

        points.append(FuturePoint(date=str(next_date.date()), predicted_pm25=round(pred, 1), category=cat))

    return points


def load_default_store() -> DataStore:
    path = DATA_PATH
    if not path.is_absolute():
        # When started from project root, also check relative to backend/.
        backend_candidate = Path(__file__).resolve().parent / path
        if not path.exists() and backend_candidate.exists():
            path = backend_candidate
    if path.exists():
        log.info("Loaded %s", path)
        return DataStore(pd.read_csv(path), path.name, DEFAULT_CITY)
    log.warning("%s not found -> using SYNTHETIC demo data", DATA_PATH)
    return DataStore(make_synthetic(DEFAULT_CITY), "synthetic", DEFAULT_CITY)


# --------------------------------------------------------------------------- #
# App
# --------------------------------------------------------------------------- #
@asynccontextmanager
async def lifespan(app: FastAPI):
    global _default
    _default = Dataset(DEFAULT_ID, load_default_store())
    city = _default.store.resolve(DEFAULT_CITY) or _default.store.main_city()
    try:
        get_bundle(_default, city)  # warm up so first request is fast
    except Exception as e:  # don't crash boot; train lazily on request
        log.error("Warm-up failed for %s: %s", city, e)
    yield


app = FastAPI(title="Air Quality Forecast API", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ORIGINS,
    allow_credentials=ORIGINS != ["*"],  # wildcard origin cannot be combined with credentials
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

DS_Q = Query(None, description="ID from POST /datasets. Omit to use the built-in dataset.")


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/datasets", response_model=DatasetOut)
def upload_dataset(file: UploadFile = File(..., description="CSV with Date + PM2.5 columns")):
    """Upload a CSV. Returns dataset_id to pass to the other endpoints."""
    raw = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"File too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)} MB).")
    if not raw.strip():
        raise HTTPException(422, "File is empty.")
    try:
        df = pd.read_csv(io.BytesIO(raw))
    except Exception:
        raise HTTPException(422, "Could not parse file as CSV.")

    try:
        store = DataStore(df, file.filename or "upload.csv", "Uploaded")
        ds = Dataset(uuid.uuid4().hex[:12], store)
        city = store.main_city()
        get_bundle(ds, city)  # train now -> bad data fails here, not later
    except ValueError as e:
        raise HTTPException(422, str(e))

    with _lock:
        register_dataset(ds)
    return DatasetOut(
        dataset_id=ds.id,
        filename=store.source,
        rows=len(store.df),
        cities=store.cities,
        default_city=city,
        date_start=str(store.df["Date"].min().date()),
        date_end=str(store.df["Date"].max().date()),
        columns_used=[c for c in POLLUTANTS if c in store.df.columns],
        expires_in_minutes=DATASET_TTL_S // 60,
    )


@app.get("/cities", response_model=CitiesOut)
def cities(dataset_id: Optional[str] = DS_Q):
    ds = get_dataset(dataset_id)
    return CitiesOut(
        dataset_id=ds.id,
        cities=ds.store.cities,
        default_city=resolve_or_404(ds, None),
        data_source=ds.store.source,
    )


@app.get("/bands", response_model=List[BandOut])
def bands():
    return [
        BandOut(category=c, upper_limit=None if lim == float("inf") else lim, advice=a)
        for lim, c, a in BANDS
    ]


@app.get("/forecast", response_model=ForecastOut)
def forecast(city: Optional[str] = Query(None), dataset_id: Optional[str] = DS_Q):
    ds = get_dataset(dataset_id)
    city = resolve_or_404(ds, city)
    b = bundle_or_422(ds, city)
    x = b.feat.drop(columns="target").dropna().iloc[[-1]]
    p = float(b.model.predict(x)[0])
    cat, adv = health_alert(p)
    last_date = x.index[0]
    return ForecastOut(
        dataset_id=ds.id,
        city=city,
        forecast_date=str((last_date + pd.Timedelta(days=1)).date()),
        predicted_pm25=round(p, 1),
        category=cat,
        advice=adv,
        last_observed_date=str(last_date.date()),
        last_observed_pm25=round(float(b.data.loc[last_date, "PM2.5"]), 1),
        model_trained_at=b.trained_at,
        data_source=ds.store.source,
    )


@app.get("/history", response_model=HistoryOut)
def history(
    city: Optional[str] = Query(None),
    days: int = Query(30, ge=1, le=365, description="Most recent N days"),
    dataset_id: Optional[str] = DS_Q,
):
    ds = get_dataset(dataset_id)
    city = resolve_or_404(ds, city)
    b = bundle_or_422(ds, city)
    tail = b.data["PM2.5"].tail(days)
    pts = [
        HistoryPoint(date=str(d.date()), pm25=round(float(v), 1), category=health_alert(v)[0])
        for d, v in tail.items()
    ]
    return HistoryOut(city=city, days=len(pts), points=pts)


@app.get("/forecast_future", response_model=FutureOut)
def forecast_future(
    city: Optional[str] = Query(None),
    days: int = Query(7, ge=1, le=30, description="Number of future days to project"),
    dataset_id: Optional[str] = DS_Q,
):
    """
    Multi-day PM2.5 projection based on iterative 1-day-ahead predictions.
    This is an indicative trend, not an official AQI forecast.
    """
    ds = get_dataset(dataset_id)
    city = resolve_or_404(ds, city)
    b = bundle_or_422(ds, city)
    pts = predict_future(b, days)
    return FutureOut(city=city, horizon_days=len(pts), points=pts)


@app.get("/metrics", response_model=MetricsOut)
def metrics(city: Optional[str] = Query(None), dataset_id: Optional[str] = DS_Q):
    ds = get_dataset(dataset_id)
    city = resolve_or_404(ds, city)
    return bundle_or_422(ds, city).metrics


@app.post("/retrain", response_model=MetricsOut)
def retrain(
    city: Optional[str] = Query(None),
    dataset_id: Optional[str] = DS_Q,
    x_api_key: Optional[str] = Header(None),
):
    if not ADMIN_TOKEN:
        raise HTTPException(status_code=403, detail="Retrain disabled (ADMIN_TOKEN not set)")
    if x_api_key != ADMIN_TOKEN:
        raise HTTPException(status_code=401, detail="Bad or missing X-API-Key")
    ds = get_dataset(dataset_id)
    city = resolve_or_404(ds, city)
    return bundle_or_422(ds, city, force=True).metrics


# --------------------------------------------------------------------------- #
# Frontend (static files served when the frontend/ folder is present)
# --------------------------------------------------------------------------- #
@app.get("/", include_in_schema=False)
def serve_frontend():
    index_file = FRONTEND_DIR / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    return {"status": "ok", "docs": "/docs", "message": "Frontend not found. API is running."}


@app.get("/styles.css", include_in_schema=False)
def serve_styles():
    path = FRONTEND_DIR / "styles.css"
    if path.exists():
        return FileResponse(path, media_type="text/css")
    raise HTTPException(status_code=404, detail="Not found")


@app.get("/app.js", include_in_schema=False)
def serve_app_js():
    path = FRONTEND_DIR / "app.js"
    if path.exists():
        return FileResponse(path, media_type="application/javascript")
    raise HTTPException(status_code=404, detail="Not found")
