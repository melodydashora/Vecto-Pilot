// Leave some of the phone's three-second target for transit and rendering.
// One monotonic deadline covers every awaited stage after request parsing.
// A slow provider may ignore AbortSignal. Racing it still bounds our wait.
export const PHASE1_BUDGET_MS = 2700;

export class Phase1Timeout extends Error {
  constructor(stage) {
    super(`Offer analysis deadline reached during ${stage}`);
    this.stage = stage;
  }
}

export function createPhase1Budget({ ms = PHASE1_BUDGET_MS, now = () => performance.now() } = {}) {
  const deadline = now() + ms;
  const check = stage => {
    if (now() >= deadline) throw new Phase1Timeout(stage);
  };
  async function run(stage, work) {
    check(stage);
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Phase1Timeout(stage);
          reject(error);
          controller.abort(error);
        }, Math.max(1, Math.ceil(deadline - now())));
      });
      const result = await Promise.race([work(controller.signal), timeout]);
      check(stage); // A delayed event loop can resolve work before the timer fires.
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  return { run, check };
}
