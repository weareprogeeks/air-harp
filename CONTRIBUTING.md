# Contributing to Air Harp

Thanks for helping. Air Harp is a plain static site: no build step.

1. Fork the repo and clone it.
2. Run `./scripts/fetch-model.sh`, then `python3 -m http.server 8000` and open http://localhost:8000.
3. Make a small, focused change on a branch.
4. Test with a real camera, on desktop and, if you can, a phone. Check the browser console for errors.
5. Open a pull request. Describe what changed, why, and how you tested it. Add a short screen recording for visual changes.

Guidelines:

- Keep it dependency free. New libraries need a clear reason and a compatible license.
- Keep tracking on device. Do not add network calls that send camera frames.
- Match the existing code style in `app.js`.
- By contributing you agree your work is released under the MIT license.

Bugs and ideas: open an issue with your browser, device and steps to reproduce.
