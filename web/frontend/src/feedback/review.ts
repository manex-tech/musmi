import type { TajweedHeads, TajweedModel, TajweedReference } from "@quran-lab/tajweedformer";
import { edited, feedbackHeads, type Calibration, type FeedbackHeads, type FeedbackInput, type evaluateFeedback } from "./engine";

type Result = ReturnType<typeof evaluateFeedback>;

export async function readReference(reference: TajweedReference, surah: number, ayah: number): Promise<FeedbackInput> {
  await reference.fetch();
  const [expected, words] = await Promise.all([reference.units(surah,ayah),reference.words(surah,ayah)]);
  const path = expected.units.filter(id=>id !== 1);
  const lengthening: FeedbackInput["lengthening"] = [];
  const geminate: number[] = [];
  let offset = 0;
  for (const word of words) {
    if (word.units.some((id,i)=>path[offset+i] !== id)) throw new Error("Reference units differ from the expected reading");
    for (const madd of word.madd) {
      if (madd.maddLetter && madd.maddClass !== "consonant_length") {
        lengthening.push({unit:offset+madd.unit,class:madd.maddClass,scoring:madd.accepted});
      }
    }
    word.flags.forEach((flags,i)=>{if(flags.geminate) geminate.push(offset+i);});
    offset += word.units.length;
  }
  if (offset !== path.length) throw new Error("Incomplete phonetic reference");
  return {...expected,lengthening,geminate};
}

function evaluateInWorker(...data: Parameters<typeof evaluateFeedback>): Promise<Result> {
  return new Promise(resolve => {
    const worker = new Worker(new URL("./worker.ts",import.meta.url),{type:"module"});
    const finish = (result: Result) => {
      worker.terminate();
      resolve(result);
    };
    worker.onmessage = (event: MessageEvent<{result:Result}>) => finish(event.data.result);
    worker.onerror = () => finish(null);
    worker.onmessageerror = () => finish(null);
    worker.postMessage(data);
  });
}

export async function reviewAyah(
  model: TajweedModel, context: string, take: TajweedHeads, surah: number, ayah: number, words: string[],
): Promise<string[] | null> {
  if (!model.reference || !model.calibration?.context(context)) return null;
  const heads: Partial<FeedbackHeads> = {};
  for (const name of feedbackHeads) {
    const head = take.get(name);
    if (!head) return null;
    heads[name] = head;
  }
  const input = await readReference(model.reference,surah,ayah);
  const result = await evaluateInWorker(heads as FeedbackHeads,model.calibration.json as unknown as Calibration,context,input);
  if (!result?.hasReading) return null;
  const lines: string[] = [];
  const sound = (ids: number[]) => ids.map(id=>model.tokens.name(id) ?? String(id)).join(" ");
  const canLabelWords = words.length === new Set(result.pathWord).size;
  const atWord = (i: number) => "Word " + (i+1) + (canLabelWords && words[i] ? " ("+words[i]+")" : "");
  const shown = new Set<number>();
  for (const site of result.sites) {
    if (!site.winner) continue;
    const change = site.best[site.winner];
    const alternative = edited(site.window,change.index-site.i,change);
    lines.push(atWord(site.word)+(alternative.length
      ? ": heard "+sound(alternative)+" where the ayah has "+sound(site.window)+"."
      : ": the model did not clearly hear "+sound(site.window)+"."));
    shown.add(site.word);
  }
  for (const item of result.madd) {
    if (item.flagged) lines.push(atWord(result.pathWord[item.i])+": madd on "+sound([result.path[item.i]])+" sounded like "+item.count+" counts. Expected "+item.scoring.join(", ")+".");
  }
  for (const item of result.qalqalah) {
    if (item.flagged) lines.push(atWord(result.pathWord[item.i])+": qalqalah was unclear on "+sound([result.path[item.i]])+".");
  }
  for (const item of result.gemination) {
    if (item.flagged) lines.push(atWord(result.pathWord[item.i])+": shadda was unclear on "+sound([result.path[item.i]])+".");
  }
  for (const word of result.words) {
    if (word.flagged && !shown.has(word.word)) lines.push(atWord(word.word)+": the model heard a possible difference. Try this word again.");
  }
  return lines;
}
