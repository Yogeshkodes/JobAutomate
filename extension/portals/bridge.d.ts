export type BridgeResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { name: string; message: string } };

export function callAdapter(
  name: unknown,
  action: unknown,
  expectedOrigin: unknown,
  doc?: Document,
): Promise<BridgeResult>;
