import type { TajweedModel } from "@quran-lab/tajweedformer";
import type { QuranText } from "./quran-words";

export interface AyahPosition {
  surah: number;
  ayah: number;
  word: number;
}

interface ReferenceAyah {
  surah: number;
  ayah: number;
  units: number[];
  words: number[];
}

const seedLength = 7;
const maximumEvidence = 26;
const fuzzySeedLength = 5;

// Length variation alone should not move the reader to a different verse.
const normalize = (token: number) => token >= 34 && token <= 36 ? token - 3 : token;
let cache: {model: TajweedModel; index: Promise<AyahIndex | null>} | undefined;

export function loadAyahIndex(model: TajweedModel, quran: QuranText) {
  if (cache?.model === model) return cache.index;
  const reference = model.reference;
  if (!reference) return Promise.resolve(null);
  const index = (async () => {
    await reference.fetch();
    const ayahs = [...quran.values()];
    const rows: ReferenceAyah[] = [];
    for (let start = 0; start < ayahs.length; start += 64) {
      const batch = ayahs.slice(start, start + 64);
      rows.push(...await Promise.all(batch.map(async ({surah, ayah}) => ({
        surah, ayah, ...await reference.units(surah, ayah),
      }))));
    }
    return new AyahIndex(rows, model.tokens.blank, model.tokens.wordBar);
  })().catch(error => {
    if (cache?.model === model) cache = undefined;
    throw error;
  });
  cache = {model, index};
  return index;
}

export class AyahIndex {
  private readonly tokens: Uint8Array;
  private readonly verses: Uint16Array;
  private readonly words: Uint16Array;
  private readonly ends = new Map<number, number[]>();
  private readonly anchors = new Map<number, number[]>();
  private tokenCount = 0;

  private readonly ayahs: ReferenceAyah[];
  private readonly blank: number;
  private readonly bar: number;

  constructor(ayahs: ReferenceAyah[], blank = 0, bar = 1) {
    this.ayahs = ayahs;
    this.blank = blank;
    this.bar = bar;
    const size = ayahs.reduce((total, ayah) => total + ayah.units.length, 0);
    this.tokens = new Uint8Array(size);
    this.verses = new Uint16Array(size);
    this.words = new Uint16Array(size);
    let index = 0;
    for (const [i, ayah] of ayahs.entries()) {
      for (const [j, token] of ayah.units.entries()) {
        if (token === blank || token === bar) continue;
        this.tokens[index] = normalize(token);
        this.verses[index] = i;
        this.words[index] = ayah.words[j] + 1;
        if (index >= seedLength - 1) {
          this.add(this.ends, this.key(this.tokens, index, seedLength), index);
        }
        if (index >= fuzzySeedLength - 1) this.add(this.anchors, this.key(this.tokens, index, fuzzySeedLength), index);
        index++;
      }
    }
    this.tokenCount = index;
  }

  private add(table: Map<number, number[]>, key: number, end: number) {
    const entries = table.get(key);
    if (entries) entries.push(end);
    else table.set(key, [end]);
  }

  private key(tokens: ArrayLike<number>, end: number, length: number): number {
    let key = 0;
    for (let i = end - length + 1; i <= end; i++) key = key * 38 + tokens[i];
    return key;
  }

  match(recent: readonly number[], previous?: AyahPosition): AyahPosition | undefined {
    const audible = recent.filter(id => id !== this.blank && id !== this.bar);
    const targets = audible.slice(-maximumEvidence).map(normalize);
    if (targets.length < seedLength) return;
    const last = targets.length - 1;
    const candidates = this.ends.get(this.key(targets, last, seedLength)) ?? [];
    let best: AyahPosition | undefined;
    let bestScore = 0;
    let second = 0;
    const completeAyahs: AyahPosition[] = [];
    for (const end of candidates) {
      let score = seedLength;
      while (score <= last && score <= end && targets[last - score] === this.tokens[end - score]) score++;
      const ayah = this.ayahs[this.verses[end]];
      const candidate = {surah: ayah.surah, ayah: ayah.ayah, word: this.words[end]};
      const start = end - score + 1;
      if (!previous && score === audible.length && (start === 0 || this.verses[start - 1] !== this.verses[end])
        && (end === this.tokenCount - 1 || this.verses[end + 1] !== this.verses[end])) {
        completeAyahs.push(candidate);
      }
      if (best && candidate.surah === best.surah && candidate.ayah === best.ayah && candidate.word === best.word) {
        bestScore = Math.max(bestScore, score);
        continue;
      }
      if (score > bestScore) {
        second = bestScore;
        bestScore = score;
        best = candidate;
      } else {
        second = Math.max(second, score);
      }
    }
    const adjacent = previous && best && previous.surah === best.surah
      && best.ayah >= previous.ayah && best.ayah <= previous.ayah + 1;
    if (best && bestScore >= (adjacent ? seedLength : 9) && bestScore - second >= 2) return best;
    // A whole ayah can also occur as a phrase inside a longer verse. Prefer the
    // complete match at the start of a take, provided it identifies one ayah.
    if (completeAyahs.length === 1) return completeAyahs[0];
    return this.approximate(targets);
  }

  // Recover from a small number of misheard sounds. Candidate windows still need
  // exact phoneme anchors, and an ambiguous match never changes the open ayah.
  private approximate(targets: number[]): AyahPosition | undefined {
    if (targets.length < 12) return;
    const ends = new Set<number>();
    for (let i = fuzzySeedLength - 1; i < targets.length; i++) {
      const anchors = this.anchors.get(this.key(targets, i, fuzzySeedLength));
      if (!anchors || anchors.length > 55) continue;
      for (const anchor of anchors) {
        const projectedEnd = anchor + targets.length - 1 - i;
        for (let end = projectedEnd - 2; end <= projectedEnd + 2; end++) {
          if (end >= targets.length - 3 && end < this.tokenCount) ends.add(end);
        }
      }
    }
    let best: {end: number; distance: number} | undefined;
    let second = Infinity;
    for (const end of ends) {
      const distance = this.distance(targets, end);
      if (best && this.verses[end] === this.verses[best.end]) {
        if (distance < best.distance) best = {end, distance};
      } else if (!best || distance < best.distance) {
        second = best?.distance ?? Infinity;
        best = {end, distance};
      } else {
        second = Math.min(second, distance);
      }
    }
    if (!best || best.distance > Math.min(3, Math.floor(targets.length / 6)) || second - best.distance < 2) return;
    const {surah, ayah} = this.ayahs[this.verses[best.end]];
    return {surah, ayah, word: this.words[best.end]};
  }

  private distance(targets: number[], end: number): number {
    // Free leading alignment within two tokens of the projected start.
    const start = Math.max(0, end + 1 - targets.length - 2);
    const width = end + 1 - start;
    let previous = new Uint8Array(width + 1);
    let next = new Uint8Array(width + 1);
    for (let i = 0; i <= width; i++) previous[i] = Math.max(0, i - 4);
    for (let row = 0; row < targets.length; row++) {
      next[0] = row + 1;
      for (let j = 1; j <= width; j++) {
        next[j] = Math.min(previous[j] + 1, next[j - 1] + 1,
          previous[j - 1] + Number(targets[row] !== this.tokens[start + j - 1]));
      }
      [previous, next] = [next, previous];
    }
    return previous[width];
  }
}
