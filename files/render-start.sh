#!/usr/bin/env bash
set -e

# Run from the backend directory so uvicorn can import main.py and
# air_quality_forecast.py directly (no backend package import required).
if [ -d "backend" ]; then
  cd backend
elif [ -d "files/backend" ]; then
  cd files/backend
else
  echo "Could not find backend directory. Make sure backend/ is at the repository root."
  exit 1
fi

exec uvicorn main:app --host 0.0.0.0 --port "$PORT"
