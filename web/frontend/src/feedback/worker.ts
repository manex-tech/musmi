import { evaluateFeedback } from "./engine";

self.onmessage = (event: MessageEvent<Parameters<typeof evaluateFeedback>>) => {
  try {
    self.postMessage({ result: evaluateFeedback(...event.data) });
  } catch {
    self.postMessage({ result: null });
  }
};
