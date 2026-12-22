# Timeline Video Editor

A Windows desktop editor for combining video, narration and music. Cut a take at the playhead, add a picture-in-picture angle and adjust the mix before exporting with FFmpeg. Electron provides the native file dialogs and a local Node server handles media operations.

## Run from source

Install Node.js with npm and make sure both `ffmpeg` and `ffprobe` are available on your PATH. In the repository root, run the following.

```sh
ffmpeg -version
ffprobe -version
npm ci
npm start
```

Use `npm run dist` on Windows to build the NSIS installer in `dist/`. For browser-based development, `npm run start:web` serves the web interface at [localhost:5173](http://localhost:5173/). Native desktop dialogs require Electron.

## Try an edit

1. Import a short clip, place the playhead halfway through and press **S** to split it.
2. Drag a clip edge to trim it. Leave a gap for black frames or close the gap to join the shots.
3. Add music at the playhead or place a second video on the picture-in-picture track. Adjust volume and fades per clip.
4. Preview the mix at a low listening level before exporting. Large gain changes can be loud even with the limiter enabled.

Use **Ctrl+Z** and **Ctrl+Y** to undo and redo timeline edits. Removing an imported file from the media library cannot be undone.

## Architecture and storage

| Component | Responsibility |
| --- | --- |
| [main.js](main.js) and [preload.js](preload.js) | Desktop lifecycle, file dialogs and bridge to the renderer |
| [public/app.js](public/app.js) | Timeline interactions, preview and edit history |
| [server.js](server.js) | Loopback HTTP server, project storage, probing and export |
| [updater.js](updater.js) | Optional local installer discovery |

Desktop project files and imported media live under the Electron user data directory. The browser version defaults to local `projects/`, `uploads/` and `exports/` folders. Keep original footage separate from the project store.
