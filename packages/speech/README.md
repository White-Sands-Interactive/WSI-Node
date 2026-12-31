# @whitesands/speech

Turn recorded speech into text in Node.js. It runs on your own machine: no audio leaves it, and there is no key or native add-on. It understands English, Russian and Ukrainian.

```sh
npm install @whitesands/speech
```

```ts
import { speech } from "@whitesands/speech";

await speech.start(); // optional: load the model early

const text = await speech.toText(samples, "en");

await speech.close();
```

If you use `@whitesands/agent-player`, you already have this package. Import it from `@whitesands/agent-player/speech`.

## Audio

`samples` is a `Float32Array` of mono audio at 16 kHz, each sample from -1 to 1. Audio at another rate is not detected or converted, and comes out as wrong text.

The package does not record a microphone. If your game runs on a server, the player's audio has to be sent to it first. 16-bit audio, the usual format to send, converts like this:

```ts
const samples = Float32Array.from(new Int16Array(buffer), (sample) => sample / 32768);
```

## API

| Call | What it does |
| --- | --- |
| `speech.toText(samples, language)` | What was said, or `""` if nobody spoke. `language` is `"en"`, `"ru"` or `"uk"`. It is not detected, so pass the one being spoken. |
| `speech.start()` | Loads the model now. Without it, the first `toText()` loads the model and takes longer. |
| `speech.close()` | Frees the model's memory. The next `toText()` or `start()` loads it again. |

Your samples are copied, so you can reuse the array. Calls are answered one at a time, in order.

If the worker stops before it answers, or you call `close()`, waiting calls reject with `SpeechClosedError`. The next call starts a new worker.

## What it costs

Measured on an Apple Silicon Mac with Node 20:

| | |
| --- | --- |
| Download from npm | 36 MB |
| Loading the model | about 0.3 s |
| 4.4 s of English | about 0.2 s |
| Memory, whole process | about 275 MiB |

Importing the package loads nothing. The model loads once per process, in a worker thread, so your game keeps running while it works. An idle worker does not keep the process alive.

## Bundlers

The package finds its worker and model files next to its own code. If you bundle your server, leave it out of the bundle:

```sh
esbuild server.ts --bundle --platform=node --external:@whitesands/speech
```

## Credits

The engine and model come from [tinyasr](https://github.com/dkaraush/tinyasr) (Apache 2.0), trained primarily on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (CC BY 3.0). [Silero VAD](https://github.com/snakers4/silero-vad) (MIT) tells speech from silence. See `NOTICE`.

To update them, change the commit and hashes in `assets.json`. `npm run assets` downloads the files and checks them.
