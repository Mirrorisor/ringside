declare module "snarkjs" {
  export const groth16: {
    fullProve(input: Record<string, string>, wasm: string | Uint8Array, zkey: string | Uint8Array): Promise<{ proof: any; publicSignals: string[] }>;
    prove(zkey: string | Uint8Array, witness: { type: "mem"; data?: Uint8Array } | string, logger?: unknown, options?: { singleThread?: boolean }): Promise<{ proof: any; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: string[], proof: unknown): Promise<boolean>;
  };
  export const wtns: {
    calculate(input: Record<string, string>, wasm: string | Uint8Array, out: { type: "mem"; data?: Uint8Array } | string): Promise<void>;
  };
  export const zKey: {
    exportVerificationKey(zkey: string | Uint8Array): Promise<unknown>;
  };
}
