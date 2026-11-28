# Third-party notices

The MIT license in `LICENSE` covers Air Harp's own code (`index.html`, `app.js`, `scripts/`, docs).

## MediaPipe Tasks Vision (vendored in `vendor/`)

`vendor/vision_bundle.mjs`, `vendor/vision_wasm_internal.js` and `vendor/vision_wasm_internal.wasm` come from Google's MediaPipe Tasks Vision (`@mediapipe/tasks-vision`), which is licensed under the Apache License 2.0. The license text is in `vendor/LICENSE-MediaPipe-Apache-2.0.txt`. Project: https://github.com/google-ai-edge/mediapipe

## Hand landmarker model (not included)

The hand tracking model `hand_landmarker.task` is not stored in this repository. `scripts/fetch-model.sh` downloads it from Google's public model storage. Check Google's terms for that model before redistributing it.
