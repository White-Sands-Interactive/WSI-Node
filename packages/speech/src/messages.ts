export type Request = { id: number; samples: Float32Array; language: string };

export type Reply =
  | { type: "ready" }
  | { type: "text"; id: number; text: string }
  | { type: "failed"; id: number; reason: string };
