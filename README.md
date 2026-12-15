# Poiesis Web

Open the drawing studio at **https://vladmog.github.io/poiesis-web/**. The public site runs entirely in your browser, including drawing generation, the visual graph, and project storage. Use desktop Chrome to connect an AxiDraw over USB.

## Make your first plot

1. Click the pen on the canvas, draw a stroke, and click **Done** to save it. You can also import a photo, turn it into pen paths, or use the graph to generate a drawing.
2. In **Settings**, select your AxiDraw model and set the drawing speed, travel speed, and pen heights. Put paper in the drawing area and start with the carriage at home.
3. Choose **Plot →** to review the drawing and any placement warnings. Click **Connect AxiDraw** and select **EiBotBoard** in Chrome’s device picker.
4. Click **Plot all**. You can switch tabs while plotting. Keep the Poiesis tab open and the computer awake. Use the plot controls to pause, resume, or stop. A completed plot returns the carriage home and releases the motors.

Projects stay in this browser profile’s site storage. Reloading restores saved drawings. Clearing site data removes them. A project on localhost is separate from one created on the public site.

## Run your own copy

With Python 3 available on the build machine:

```sh
python3 frontend/build.py dist/frontend
python3 -m http.server 8730 --bind 127.0.0.1 --directory dist/frontend
```

Open http://localhost:8730/ in Chrome. The build downloads the browser Python runtime and its dependencies. Visitors only need the resulting static files. To publish a fork, enable **Settings → Pages → Source → GitHub Actions** and run the included Pages workflow. Update the live-site link above for your account.

## What runs where

The Studio editor and graph interface run on the browser’s main thread. The Python drawing engine runs in a Web Worker using Pyodide. Projects persist in IndexedDB, and the USB driver sends planned movements from Chrome to a standard belt-driven AxiDraw with a stock servo. Jogging, calibration, tiled hardware plots, and desktop time estimates are outside the browser version’s current scope.

The desktop edition is at https://github.com/vladmog/poiesis.
