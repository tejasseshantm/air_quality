#!/usr/bin/env python3
"""
Next-day PM2.5 forecasting with health alerts.

Trains a Random Forest on lagged pollutant data for one city and predicts
tomorrow's PM2.5, then maps it to an air quality category with health advice.

Usage:
    python air_quality_forecast.py --csv city_day.csv --city Bengaluru
    python air_quality_forecast.py                      # uses synthetic demo data
    python air_quality_forecast.py --csv city_day.csv --show   # also open plot windows
"""

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

POLLUTANTS = ["PM2.5", "PM10", "NO2", "SO2", "CO", "O3"]

BANDS = [
    (30, "Good", "Air is clean. Normal outdoor activity."),
    (60, "Satisfactory", "Sensitive people may feel minor breathing discomfort."),
    (90, "Moderate", "Asthma/heart patients: limit long outdoor exertion."),
    (120, "Poor", "Wear N95 outdoors. Avoid heavy exercise outside."),
    (250, "Very Poor", "Stay indoors, use air purifier, schools reduce outdoor activity."),
    (float("inf"), "Severe", "HEALTH EMERGENCY: avoid going out. Vulnerable groups stay indoors."),
]


# --------------------------------------------------------------------------- #
# Data loading
# --------------------------------------------------------------------------- #
def make_synthetic(city, n_days=1500, seed=42):
    """Generate demo data with seasonality and day-to-day memory."""
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2018-01-01", periods=n_days, freq="D")
    t = np.arange(n_days)
    season = 25 * np.cos(2 * np.pi * (t - 20) / 365)  # winter high, monsoon low
    pm25 = 45 + season + rng.normal(0, 8, n_days)
    for i in range(1, n_days):
        pm25[i] = 0.7 * pm25[i - 1] + 0.3 * pm25[i] + rng.normal(0, 3)
    pm25 = np.clip(pm25, 5, None)
    return pd.DataFrame({
        "Date": dates,
        "City": city,
        "PM2.5": pm25,
        "PM10": pm25 * 1.8 + rng.normal(0, 10, n_days),
        "NO2": 20 + 0.3 * pm25 + rng.normal(0, 5, n_days),
        "SO2": 8 + rng.normal(0, 2, n_days),
        "CO": 0.8 + 0.01 * pm25 + rng.normal(0, 0.15, n_days),
        "O3": 30 + rng.normal(0, 8, n_days),
    })


def load_data(csv_path, city):
    if csv_path:
        print(f"Loading {csv_path}")
        df = pd.read_csv(csv_path)
    else:
        print("No CSV given -> using SYNTHETIC demo data")
        df = make_synthetic(city)

    df["Date"] = pd.to_datetime(df["Date"])
    if "City" in df.columns:
        if city in set(df["City"]):
            df = df[df["City"] == city]
        else:
            print(f"Warning: city '{city}' not found in CSV; using all rows. "
                  f"Available: {sorted(df['City'].dropna().unique())[:10]}...")
    df = df.sort_values("Date").reset_index(drop=True)
    print("Raw shape:", df.shape)
    return df


# --------------------------------------------------------------------------- #
# Preprocessing and features
# --------------------------------------------------------------------------- #
def preprocess(df):
    poll = [c for c in POLLUTANTS if c in df.columns]
    if "PM2.5" not in poll:
        raise ValueError("Input data must contain a 'PM2.5' column.")
    data = df[["Date"] + poll].set_index("Date")
    data = data.asfreq("D")                                    # continuous dates
    data = data.interpolate(limit=5).dropna(subset=["PM2.5"])  # fill small gaps only
    data[poll] = data[poll].ffill().bfill()
    return data, poll


def build_features(data, poll):
    feat = pd.DataFrame(index=data.index)
    for c in poll:
        for lag in (1, 2, 3):
            feat[f"{c}_lag{lag}"] = data[c].shift(lag - 1)     # lag1 = today's value
    feat["PM25_roll7"] = data["PM2.5"].rolling(7).mean()
    feat["PM25_roll7_std"] = data["PM2.5"].rolling(7).std()
    feat["dow"] = data.index.dayofweek
    feat["month"] = data.index.month
    feat["target"] = data["PM2.5"].shift(-1)                   # TOMORROW's PM2.5
    return feat


# --------------------------------------------------------------------------- #
# Modelling
# --------------------------------------------------------------------------- #
def health_alert(pm25):
    for limit, cat, advice in BANDS:
        if pm25 <= limit:
            return cat, advice


def train_and_evaluate(feat):
    from sklearn.ensemble import RandomForestRegressor
    from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

    labelled = feat.dropna()
    split = int(len(labelled) * 0.8)
    train, test = labelled.iloc[:split], labelled.iloc[split:]
    X_tr, y_tr = train.drop(columns="target"), train["target"]
    X_te, y_te = test.drop(columns="target"), test["target"]

    model = RandomForestRegressor(
        n_estimators=300, min_samples_leaf=3, n_jobs=-1, random_state=42
    )
    model.fit(X_tr, y_tr)
    pred = model.predict(X_te)

    def report(name, p):
        print(f"{name:12s} MAE={mean_absolute_error(y_te, p):6.2f}  "
              f"RMSE={np.sqrt(mean_squared_error(y_te, p)):6.2f}  "
              f"R2={r2_score(y_te, p):5.3f}")

    print(f"\nSamples: {len(labelled)} | Features: {X_tr.shape[1]} | "
          f"Train/Test: {len(train)}/{len(test)}")
    report("Persistence", X_te["PM2.5_lag1"])   # baseline: tomorrow = today
    report("RandomForest", pred)

    true_cat = np.array([health_alert(v)[0] for v in y_te])
    pred_cat = np.array([health_alert(v)[0] for v in pred])
    print("Category accuracy:", round(float((true_cat == pred_cat).mean()), 3))

    return model, X_tr, y_te, pred


def forecast_tomorrow(model, feat, city):
    # Rows without a target (the most recent day) are exactly what we predict from.
    x = feat.drop(columns="target").dropna().iloc[[-1]]
    p = float(model.predict(x)[0])
    cat, adv = health_alert(p)
    date = (x.index[0] + pd.Timedelta(days=1)).date()
    print(f"\nForecast for {date} in {city}")
    print(f"  Predicted PM2.5 : {p:.1f} ug/m3")
    print(f"  Category        : {cat}")
    print(f"  Advice          : {adv}")


# --------------------------------------------------------------------------- #
# Plots
# --------------------------------------------------------------------------- #
def plot_results(model, X_tr, y_te, pred, out_dir):
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(1, 2, figsize=(14, 4))
    ax[0].plot(y_te.index, y_te.values, label="Actual", lw=1)
    ax[0].plot(y_te.index, pred, label="Predicted", lw=1)
    ax[0].set_title("Next-day PM2.5: actual vs predicted")
    ax[0].set_ylabel("ug/m3")
    ax[0].legend()
    imp = pd.Series(model.feature_importances_, X_tr.columns).sort_values().tail(10)
    imp.plot.barh(ax=ax[1], title="Top 10 important features")
    plt.tight_layout()
    path = out_dir / "forecast_results.png"
    fig.savefig(path, dpi=150, bbox_inches="tight")
    print(f"Saved {path}")


def plot_flowchart(out_dir):
    import matplotlib.pyplot as plt
    import matplotlib.patches as mp

    steps = ["DATA SOURCES\nCPCB / OpenAQ / Kaggle", "PREPROCESS\nclean, fill gaps",
             "FEATURES\nlags, 7-day mean", "MODEL\nRandom Forest",
             "PM2.5 FORECAST\n(tomorrow)", "ALERT\ncategory + advice"]
    fig, ax = plt.subplots(figsize=(15, 2.6))
    ax.axis("off")
    ax.set_xlim(0, len(steps) * 2.4)
    ax.set_ylim(0, 2)
    for i, s in enumerate(steps):
        x = i * 2.4 + 0.1
        ax.add_patch(mp.FancyBboxPatch((x, 0.4), 2.0, 1.2, boxstyle="round,pad=0.05",
                                       fc="#d9ecff", ec="#1f4e79"))
        ax.text(x + 1.0, 1.0, s, ha="center", va="center", fontsize=9)
        if i < len(steps) - 1:
            ax.annotate("", xy=(x + 2.35, 1.0), xytext=(x + 2.05, 1.0),
                        arrowprops=dict(arrowstyle="->"))
    path = out_dir / "flowchart.png"
    fig.savefig(path, dpi=150, bbox_inches="tight")
    print(f"Saved {path}")


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #
def main():
    parser = argparse.ArgumentParser(description="Next-day PM2.5 forecast with health alerts.")
    parser.add_argument("--csv", help="Path to city_day.csv (omit to use synthetic demo data)")
    parser.add_argument("--city", default="Bengaluru", help="City name as in the CSV (default: Bengaluru)")
    parser.add_argument("--out-dir", default="outputs", help="Folder for saved plots (default: outputs)")
    parser.add_argument("--show", action="store_true", help="Display plots in windows as well as saving them")
    args = parser.parse_args()

    if not args.show:
        import matplotlib
        matplotlib.use("Agg")  # headless-safe backend

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    df = load_data(args.csv, args.city)
    data, poll = preprocess(df)
    feat = build_features(data, poll)
    model, X_tr, y_te, pred = train_and_evaluate(feat)
    forecast_tomorrow(model, feat, args.city)

    print()
    plot_results(model, X_tr, y_te, pred, out_dir)
    plot_flowchart(out_dir)

    if args.show:
        import matplotlib.pyplot as plt
        plt.show()


if __name__ == "__main__":
    main()
