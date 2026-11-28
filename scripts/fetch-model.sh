#!/bin/sh
# Download Google's MediaPipe hand landmarker model into vendor/.
set -e
cd "$(dirname "$0")/.."
curl -fL -o vendor/hand_landmarker.task \
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task"
echo "Saved vendor/hand_landmarker.task"
