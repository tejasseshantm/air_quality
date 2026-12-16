"""
Convenience entry point so `uvicorn main:app --reload` works from the project root.

The actual app lives in backend/main.py.
Preferred commands:
  - From project root: uvicorn backend.main:app --reload
  - From backend/:     uvicorn main:app --reload
"""

from backend.main import app  # noqa: F401
