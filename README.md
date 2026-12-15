# 🍎 Bad Apple

A small experimental project inspired by the legendary **Bad Apple** animation.

This repository explores rendering, media processing, and creative visualization — recreating the iconic monochrome style of the Bad Apple video using custom code.

## 🎬 About

The original Bad Apple animation became an internet phenomenon thanks to its minimalistic black-and-white silhouette style.  
Because of its simple visuals, developers often recreate it on unusual hardware or inside software projects.

This project is my own experimental implementation.

## ⚙️ Features

- 🖤 Monochrome / silhouette rendering
- 🎥 Frame-based animation
- 🧪 Experimental visual pipeline
- 💻 Built as a personal coding playground


## 🖼️ Web app

`index.html` is a site that rebuilds the clip from your own pictures: pick one image instead of black, one instead of white, preview the result and download an MP4 with sound. Everything runs in the browser, so pictures are never uploaded.

Run it from the project folder and open http://localhost:8000:

```
python -m http.server
```

There is no build step, so it also works on GitHub Pages as is. Creating a video needs a browser with WebCodecs (recent Chrome, Edge, Safari or Firefox).

The site reads `assets/frames.bin` and `assets/audio.m4a`, which are generated from `bad_apple.mp4` by `tools/build_data.py`. MP4 files are written with [Mediabunny](https://mediabunny.dev) (MPL-2.0), and the font is Golos Text (OFL-1.1).

## Apple

<div align="center">

<img src="https://i.pinimg.com/originals/53/1c/2d/531c2d4dd893a79ff1e021e79afa5932.gif" width="600"/>

</div>

## 🚀 Idea

The goal is simple:

> Turn a simple input (image / frames / video) into a **Bad Apple-style animation**.

## 📜 Inspiration

- Touhou Project
- Bad Apple Shadow Animation
- Creative programming experiments

