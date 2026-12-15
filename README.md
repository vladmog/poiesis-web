# Poiesis Web

Open the drawing studio at **https://vladmog.github.io/poiesis-web/**. The public site runs entirely in your browser, including drawing generation, the visual graph, and project storage. Use desktop Chrome to connect an AxiDraw over USB.

## Make your first plot

1. Click the pen on the canvas, draw a stroke, and click **Done** to save it. You can also import a photo, turn it into pen paths, or use the graph to generate a drawing.
2. In **Settings**, select your AxiDraw model and set the drawing speed, travel speed, and pen heights. Put paper in the drawing area and start with the carriage at home.
3. Choose **Plot →** to review the drawing and any placement warnings. Click **Connect AxiDraw** and select **EiBotBoard** in Chrome’s device picker.
4. Use **Plot selection** to choose all drawings, a paper, a region, or one drawing. Click **Plot**. You can switch tabs while plotting. Keep the Poiesis tab open and the computer awake. Use the plot controls to pause, resume, or stop. A completed plot returns the carriage home. The X/Y motors release on connection, after each jog or plot, and while paused. Leave the carriage in place between moves. If you move it by hand, park it at home and choose **Confirm carriage at home** before jogging or plotting again.

Projects stay in this browser profile’s site storage. Reloading restores saved drawings. Clearing site data removes them. A project on localhost is separate from one created on the public site.

## Plot controls

- Choose **Connect simulator** to watch a timed run and replay it. For USB, choose **Connect AxiDraw**. Machine controls include jog, Go to X/Y, Home, pen test and motor release.
- Use **Precision align** to jog to a paper corner and then a point along its edge. For a sheet larger than the machine, **Multi-position plot** guides each placement, registration and pass. Reopening an interrupted pass lets you review how much ink actually landed.
- **Optimize plot route** shows the change in pen-up travel for your selected scope. Plot review shows estimated duration, and a running plot shows time remaining.
- In **Settings → Pen lift**, choose the stock servo or the narrow-band brushless lift fitted to your machine. Both profiles have command-level tests. Check pen height and clearance with **Pen test** on your hardware.

## Photos, text and saved programs

You can import HEIC and HEIF photos directly. Block Text uses Arimo by default. To match the desktop edition’s outlines, import its Block Text font collection (.ttc) in **Settings → Block text font**. The font stays in that browser. A Python generator saved to the library also persists there and can be reused across projects.

## Run your own copy

With Python 3 available on the build machine:

```sh
python3 frontend/build.py dist/frontend
python3 -m http.server 8730 --bind 127.0.0.1 --directory dist/frontend
```

Open http://localhost:8730/ in Chrome. The build downloads the browser Python runtime and its dependencies. Visitors only need the resulting static files. To publish a fork, enable **Settings → Pages → Source → GitHub Actions** and run the included Pages workflow. Update the live-site link above for your account.

## What runs where

The Studio editor and graph interface run on the browser’s main thread. The Python drawing engine runs in a Web Worker using Pyodide. Projects and the program library persist in IndexedDB. The USB driver sends movement commands directly from Chrome. The simulator and time estimates use the browser motion planner.

The desktop edition is at https://github.com/vladmog/poiesis.
