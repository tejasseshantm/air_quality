#!/usr/bin/env bash
set -e

if [ -f "backend/requirements.txt" ]; then
  pip install -r backend/requirements.txt
elif [ -f "files/backend/requirements.txt" ]; then
  pip install -r files/backend/requirements.txt
else
  echo "Could not find backend/requirements.txt. Make sure backend/ is at the repository root."
  exit 1
fi
