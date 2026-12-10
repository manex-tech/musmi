import "@fontsource/amiri/400.css";
import "./arabic-font.css";
import "./style.css";
import "./studio.css";
import { ayahKey, indexQuran, surahList, type QuranText, type QuranVerse } from "./lib/quran-words";
import { getPageForVerse, getRandomAyahInJuz } from "./lib/mushaf";
import { loadAyahIndex, type AyahIndex, type AyahPosition } from "./lib/ayah-follower";
import { MushafViewer } from "./lib/mushaf-view";
import { TajweedClient, type TajweedDecoded, type TajweedHeads, type TajweedModel, type TajweedSession } from "@quran-lab/tajweedformer";
import { feedbackHeads } from "./feedback/engine";
import { reviewAyah } from "./feedback/review";
import { imamApi } from "./lib/imam-api";
import { playAyahAudio, playJudgeBell } from "./lib/qari-audio";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type View = "idle" | "loading" | "load-error" | "mic-pending" | "mic-error" | "listening" | "stopped";
const VIEWS: View[] = ["idle", "loading", "load-error", "mic-pending", "mic-error", "listening", "stopped"];

function show(view: View) {
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  $("recitation").hidden = view !== "listening" && view !== "stopped";
  document.body.dataset.view = view;
  $("idle-dock").hidden = view !== "idle";
  const passage = $<HTMLButtonElement>("btn-passage");
  passage.disabled = view === "loading" || view === "mic-pending" || view === "listening";
}

// ---------------------------------------------------------------------------------------------------------------
// Loading: the Quran display text and the engine

let quranPromise: Promise<QuranText> | null = null;
function loadQuran(): Promise<QuranText> {
  quranPromise ??= fetch("/quran.json")
    .then((r) => {
      if (!r.ok) throw new Error(`${r.status} fetching the Quran text`);
      return r.json() as Promise<QuranVerse[]>;
    })
    .then(indexQuran);
  quranPromise.catch(() => (quranPromise = null));
  return quranPromise;
}

interface Passage {
  surah: number;
  fromAyah: number;
  toAyah: number;
}

let clientPromise: Promise<TajweedClient> | undefined;
function getClient() {
  if (!clientPromise) {
    const key = import.meta.env.VITE_QURANLAB_KEY;
    if (!key) return Promise.reject(new Error("Musmi’s Quran Lab key is missing."));
    clientPromise = TajweedClient.create({ key }).catch((error: unknown) => {
      clientPromise = undefined;
      throw error;
    });
  }
  return clientPromise;
}

let modelPromise: Promise<TajweedModel> | undefined;
function getModel() {
  modelPromise ??= getClient().then(async (client) => {
    await client.prefetch({ onProgress: ({ bytesDone, bytesTotal }) => {
      if (!bytesTotal) return;
      const fraction = bytesDone / bytesTotal;
      const percent = Math.round(fraction * 100);
      $("progress").style.setProperty("--progress", String(fraction));
      $("progress-track").setAttribute("aria-valuenow", String(percent));
      $("progress-label").textContent = percent + "%";
    } });
    return client.model();
  }).catch((error: unknown) => {
    modelPromise = undefined;
    throw error;
  });
  return modelPromise;
}

let lastPassage: Passage | undefined;
let currentAyah: AyahPosition | undefined;
let activeViewer: MushafViewer | undefined;
let pending: AbortController | undefined;
let take: TajweedSession | undefined;
let finishTake: (() => Promise<TajweedHeads>) | undefined;
let prompting = false;

function cancelStart() {
  pending?.abort();
  pending = undefined;
  show("idle");
}

async function startMusabaqah() {
  if (prompting || pending || take) return;
  prompting = true;
  const button = $<HTMLButtonElement>("btn-start-musabaqah");
  button.disabled = true;
  imamApi.unlockAudio();
  try {
    const reciter = $<HTMLSelectElement>("select-reciter").value || "alafasy";
    const juz = Number($<HTMLSelectElement>("select-musabaqah-juz").value || "30");
    const prompt = getRandomAyahInJuz(juz, await loadQuran());
    await playAyahAudio(prompt.surah, prompt.ayah, reciter);
    playJudgeBell();
    const fromAyah = prompt.ayah + 1;
    if (fromAyah <= prompt.totalAyahsInSurah) {
      await start({ surah: prompt.surah, fromAyah, toAyah: Math.min(fromAyah + 5, prompt.totalAyahsInSurah) });
    } else {
      await start();
    }
  } catch (error) {
    $("load-error-detail").textContent = error instanceof Error ? error.message : String(error);
    show("load-error");
  } finally {
    prompting = false;
    button.disabled = false;
  }
}

async function showSampleResult(heard: string | null) {
  const result = document.createElement("pre");
  result.id = "quranlab-sample-result";
  try {
    const diagnosis = await (await getClient()).diagnose();
    result.textContent = JSON.stringify({ heard, diagnosis }, null, 2);
  } catch (error) {
    result.textContent = JSON.stringify({ heard, error: String(error) });
  }
  (heard === null ? $("view-load-error") : $("view-stopped")).append(result);
}

async function start(passage?: Passage, useSample = false) {
  if (take || pending) return;
  lastPassage = passage;
  currentAyah = passage && {surah: passage.surah, ayah: passage.fromAyah, word: 1};
  const request = new AbortController();
  pending = request;
  $("heard").textContent = "";
  $("tajweed-review").hidden = true;
  $("tajweed-flags").replaceChildren();
  try {
    show("loading");
    const [model, quran] = await Promise.all([getModel(), loadQuran()]);
    if (request.signal.aborted) return;

    const viewer = new MushafViewer({ container: $("mushaf-container"), quran });
    activeViewer = viewer;
    const verse = passage && quran.get(ayahKey(passage.surah, passage.fromAyah));
    viewer.setPage(passage ? getPageForVerse(passage.surah, passage.fromAyah) : 1);
    $("ayah").textContent = verse?.words.join(" ") ?? "";
    $("place").textContent = verse && passage ? verse.surahNameEn + " " + ayahKey(passage.surah, passage.fromAyah) : "Free recitation";
    $("hint").textContent = "Recite a few words so Musmi can find your place.";
    $("single-ayah-imam-bar").hidden = !passage;
    const review = !useSample && passage && passage.fromAyah === passage.toAyah
      && !$<HTMLInputElement>("passage-other-riwaya").checked;
    const context = review && model.calibration && model.reference
      ? (await (await getClient()).diagnose()).context ?? model.defaultContext : undefined;
    if (request.signal.aborted) return;
    show("mic-pending");
    const sample = useSample ? model.sampleClips[0] : undefined;
    if (useSample && !sample) throw new Error("Quran Lab supplied no sample clip.");
    const session = await model.listen(sample ? { from: sample } : context ? { context, heads: [...feedbackHeads] } : {});
    if (request.signal.aborted) {
      await session.cancel();
      return;
    }
    take = session;
    let finished: Promise<TajweedHeads> | undefined;
    finishTake = () => finished ??= session.finish();

    let follower: AyahIndex | null = null;
    let lastDecoded: TajweedDecoded | undefined;
    let followed: AyahPosition | undefined;
    let firstFollowed: AyahPosition | undefined;
    let continuous = true;
    let offPassage = false;
    const selectLocation = (decoded: TajweedDecoded) => {
      const settled = decoded.isFinal ? decoded.tokens.length : decoded.settled;
      const unitIds = decoded.tokens.slice(Math.max(0, settled - 48), settled).map(token => token.id);
      const match = follower?.match(unitIds, followed);
      if (!match) return;
      const text = quran.get(ayahKey(match.surah, match.ayah));
      if (!text) return;
      if (followed?.surah === match.surah && followed.ayah === match.ayah && followed.word === match.word) return;
      if (followed && (followed.surah !== match.surah || match.ayah < followed.ayah || match.ayah > followed.ayah + 1)) continuous = false;
      if (passage && (match.surah !== passage.surah || match.ayah < passage.fromAyah || match.ayah > passage.toAyah)) offPassage = true;
      const changedVerse = followed?.surah !== match.surah || followed.ayah !== match.ayah;
      followed = match;
      firstFollowed ??= match;
      currentAyah = match;
      if (changedVerse) {
        $("ayah").textContent = text.words.join(" ");
        $("place").textContent = text.surahNameEn + " · " + ayahKey(text.surah, text.ayah);
        $("hint").textContent = "Following your recitation.";
        $("single-ayah-imam-bar").hidden = false;
      }
      viewer.highlightWord(match);
    };
    void loadAyahIndex(model, quran).then(index => {
      if (take !== session) return;
      follower = index;
      if (lastDecoded) selectLocation(lastDecoded);
    }).catch(error => console.warn("Ayah following is temporarily unavailable", error));

    show("listening");
    pending = undefined;
    let heard = "";
    for await (const { decoded } of session.chunks) {
      lastDecoded = decoded;
      selectLocation(decoded);
      heard = decoded.text;
      $("heard").textContent = heard;
      $("heard").dataset.final = String(decoded.isFinal);
    }
    if (!useSample && continuous && firstFollowed && followed) {
      session.reportRecited(followed.surah, firstFollowed.ayah, followed.ayah);
    }
    if (useSample) await showSampleResult(heard);
    $("summary").textContent = heard ? "Recitation complete." : "No recitation was detected.";
    show("stopped");
    if (review && heard && passage && offPassage) {
      $("tajweed-review").hidden = false;
      $("tajweed-status").textContent = "The recitation moved outside the selected ayah. Choose the ayah you want to review and recite it once.";
    } else if (review && heard && passage) {
      $("tajweed-review").hidden = false;
      $("tajweed-status").textContent = "Checking the completed ayah…";
      try {
        const flags = context ? await reviewAyah(model, context, await finishTake(), passage.surah, passage.fromAyah, verse?.words ?? []) : null;
        $("tajweed-status").textContent = flags === null ? "Strict feedback is unavailable for this take." : flags.length ? "Places to listen to again" : "No differences flagged by the strict checks.";
        $("tajweed-flags").replaceChildren(...(flags ?? []).map(text => {
          const item = document.createElement("li");
          item.textContent = text;
          return item;
        }));
      } catch {
        $("tajweed-status").textContent = "Strict feedback is unavailable for this take.";
      }
    }
  } catch (error) {
    if (request.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    if (document.body.dataset.view === "mic-pending" && !useSample) {
      $("mic-error-title").textContent = "Couldn’t start the microphone";
      $("mic-error-detail").textContent = message;
      show("mic-error");
    } else {
      $("load-error-detail").textContent = message;
      show("load-error");
      if (useSample) await showSampleResult(null);
    }
  } finally {
    if (pending === request) pending = undefined;
    if (!request.signal.aborted) {
      take = undefined;
      finishTake = undefined;
    }
  }
}

async function stop() {
  const session = take;
  if (!session) return;
  const button = $<HTMLButtonElement>("btn-stop");
  if (button.disabled) return;
  button.disabled = true;
  try {
    await finishTake?.();
  } catch (error) {
    $("load-error-detail").textContent = error instanceof Error ? error.message : String(error);
    show("load-error");
  } finally {
    button.disabled = false;
  }
}

async function fillPassagePicker() {
  const select = $<HTMLSelectElement>("passage-surah");
  if (select.dataset.ready) return;
  try {
    const list = surahList(await loadQuran());
    select.replaceChildren(
      ...list.map((s) => {
        const o = document.createElement("option");
        o.value = String(s.surah);
        o.textContent = `${s.surah}. ${s.nameEn}`;
        o.dataset.ayahs = String(s.ayahs);
        return o;
      }),
    );
    select.value = "112";
    select.dataset.ready = "1";
    syncRange();
  } catch {
    select.firstElementChild!.textContent = "Couldn't load the surah list";
  }
}

function syncRange() {
  const select = $<HTMLSelectElement>("passage-surah");
  const max = Number(select.selectedOptions[0]?.dataset.ayahs ?? 286);
  const from = $<HTMLInputElement>("passage-from");
  const to = $<HTMLInputElement>("passage-to");
  from.max = to.max = String(max);
  if (Number(from.value) > max) from.value = "1";
  if (Number(to.value) > max || Number(to.value) < Number(from.value)) to.value = from.value;
}


const picker = $<HTMLDetailsElement>("passage");
const challenge = $<HTMLDetailsElement>("challenge");

function selection(): Passage {
  const surah = Number($<HTMLSelectElement>("passage-surah").value) || 112;
  const fromAyah = Number($<HTMLInputElement>("passage-from").value) || 1;
  const toAyah = Number($<HTMLInputElement>("passage-to").value) || fromAyah;
  return { surah, fromAyah, toAyah };
}

async function updatePreview() {
  syncRange();
  const pass = selection();
  try {
    const verse = (await loadQuran()).get(ayahKey(pass.surah, pass.fromAyah));
    const current = selection();
    if (!verse || pass.surah !== current.surah || pass.fromAyah !== current.fromAyah) return;
    $("preview-reference").textContent = verse.surahNameEn + " · " + ayahKey(pass.surah, pass.fromAyah);
    $("preview-ayah").textContent = verse.words.join(" ");
  } catch {
    // Keep the existing preview if the Quran data is temporarily unavailable.
  }
}

for (const [panel, id] of [[picker, "btn-choose"], [challenge, "btn-challenge"]] as const) {
  $(id).addEventListener("click", () => {
    const opening = !panel.open;
    picker.open = false;
    challenge.open = false;
    panel.open = opening;
    if (opening) panel.querySelector("summary")?.focus();
  });
  panel.addEventListener("toggle", () => $(id).setAttribute("aria-expanded", String(panel.open)));
}
if (matchMedia("(max-width: 600px)").matches) picker.open = true;
void fillPassagePicker();

$("passage-surah").addEventListener("change", () => {
  $<HTMLInputElement>("passage-from").value = "1";
  $<HTMLInputElement>("passage-to").value = "1";
  void updatePreview();
});
$("passage-from").addEventListener("change", () => {
  $<HTMLInputElement>("passage-to").value = $<HTMLInputElement>("passage-from").value;
  void updatePreview();
});
$<HTMLFormElement>("passage-form").addEventListener("submit", event => {
  event.preventDefault();
  void updatePreview();
  picker.open = false;
  $("btn-start").focus();
});
$("btn-start").addEventListener("click", () => {
  if (!$<HTMLFormElement>("passage-form").reportValidity()) return;
  imamApi.stop();
  void start(selection());
});
$("btn-free").addEventListener("click", () => {
  imamApi.stop();
  void start();
});
$("btn-done").addEventListener("click", () => {
  imamApi.stop();
  show("idle");
  $("btn-start").focus();
});
$("btn-listen").addEventListener("click", async () => {
  const button = $("btn-listen");
  if (imamApi.isPlaying()) {
    imamApi.stop();
    button.textContent = "Listen";
    return;
  }
  imamApi.unlockAudio();
  const pass = selection();
  button.textContent = "Stop audio";
  try {
    await imamApi.playVerse(pass.surah, pass.fromAyah);
  } catch (error) {
    console.error("Could not play the selected ayah", error);
  } finally {
    button.textContent = "Listen";
  }
});

$("btn-start-musabaqah")?.addEventListener("click", () => void startMusabaqah());
$("btn-again").addEventListener("click", () => void start(lastPassage));
$("btn-retry-load").addEventListener("click", () => void start(lastPassage));
$("btn-retry-mic").addEventListener("click", () => void start(lastPassage));
$("btn-stop").addEventListener("click", () => void stop());
$("btn-cancel").addEventListener("click", () => cancelStart());

let singleVerseMode = true; // Default: single verse view
$("btn-toggle-view")?.addEventListener("click", () => {
  singleVerseMode = !singleVerseMode;
  $("mushaf-container").hidden = singleVerseMode;
  $("ayah").hidden = !singleVerseMode;
  $("btn-toggle-view").textContent = singleVerseMode ? "Full Page View" : "Ayah View";
  if (!singleVerseMode && currentAyah && activeViewer) {
    activeViewer.setPage(getPageForVerse(currentAyah.surah, currentAyah.ayah));
    activeViewer.highlightWord(currentAyah, false);
  }
});

// Wire Imam selector in the single-verse bar
$("single-select-imam")?.addEventListener("change", () => {
  imamApi.setImam($<HTMLSelectElement>("single-select-imam").value);
});

// Wire "Listen to Imam" button in the single-verse bar
$("btn-play-verse-imam")?.addEventListener("click", async () => {
  imamApi.unlockAudio();
  const waveEl = $("single-imam-wave");
  const txt = $("txt-play-verse-imam");
  if (imamApi.isPlaying()) {
    imamApi.stop();
    waveEl.hidden = true;
    txt.textContent = "Listen to Imam";
    return;
  }
  const s = currentAyah?.surah ?? 1;
  const a = currentAyah?.ayah ?? 1;
  txt.textContent = "Stop";
  waveEl.hidden = false;
  try {
    await imamApi.playVerse(s, a);
  } catch (e) {
    console.error("Imam play error:", e);
  }
  txt.textContent = "Listen to Imam";
  waveEl.hidden = true;
});

// Wire "Test Audio" button in the Musabaqah card
$("btn-test-imam")?.addEventListener("click", async () => {
  imamApi.unlockAudio();
  const txt = $("txt-test-imam");
  if (imamApi.isPlaying()) {
    imamApi.stop();
    txt.textContent = "Test Audio";
    return;
  }
  const reciter = $<HTMLSelectElement>("select-reciter")?.value || "alafasy";
  imamApi.setImam(reciter);
  txt.textContent = "Stop";
  try {
    await imamApi.playVerse(1, 1, reciter);
  } catch (e) {
    console.error("Test audio error:", e);
  }
  txt.textContent = "Test Audio";
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) void stop();
});

show("idle");

if (import.meta.env.DEV && new URLSearchParams(location.search).has("quranlab-sample")) {
  void start(undefined, true);
} else {
  void Promise.all([getModel(), loadQuran()]).then(([model, quran]) => loadAyahIndex(model,quran)).catch(() => undefined);
}
