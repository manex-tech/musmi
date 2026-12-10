# Musmi‘ (مُسْمِع)

Musmi is a Quran recitation practice app by Manex Technologies. Choose a passage to display its first ayah and Mushaf page, or start free recitation. The app shows what it hears as you recite. Musabaqah practice plays an Imam’s prompt from a selected Juz, followed by a chime to begin reciting.

The recitation screen uses Quran Lab’s TajweedFormer V4 through `@quran-lab/tajweedformer` 4.1.0. Recognition runs in the browser. The first use downloads the model, and subsequent visits can reuse the cached model. Quran Lab may invite learners to share recitation recordings with their consent. See [Quran Lab’s privacy information](https://sdk.quranlab.ai/privacy).

## Strict tajweed review

Choose the same ayah in both passage fields, recite it in Hafs from its first word, and stop at the end of the ayah. Musmi uses the model’s validated strict calibration on the completed take. Available checks depend on the model build and may include vowel and consonant differences, vowel length, madd, qalqalah and shadda. Free recitation, multi-ayah passages and other readings display what the model heard. A take with no flags can still contain mistakes.

## Running the web app

Use Node.js 20.19+ or 22.12+. Get a Web development key from the [Quran Lab developer portal](https://sdk.quranlab.ai/) and set `VITE_QURANLAB_KEY` in `web/frontend/.env.development.local`. Production builds use an origin-bound production key under the same variable in the hosting environment or `web/frontend/.env.production.local`.

```sh
npm --prefix web/frontend ci
npm --prefix web/frontend run dev
npm --prefix web/frontend run build
```

Open `http://localhost:5173/app.html` to use the microphone, or add `?quranlab-sample` in development to run the official sample clip and see SDK diagnostics.

## Authors & Attribution

- **Musmi‘ Development & UI:** [Manex Technologies](https://github.com/manex-tech) (`manextechnologies@gmail.com`).
- **Base Recitation Engine:** [Tilawa](https://github.com/yazinsai/tilawa) developed by Yazin Alirhayim and contributors (MIT License).
- **Quran Text:** Tanzil Project.
- **Dataset / Training:** Evaluated on tlog (Tarteel, CC-BY) and QUD alignment benchmarks.
- See [`NOTICE.md`](./NOTICE.md) for full licensing information.
