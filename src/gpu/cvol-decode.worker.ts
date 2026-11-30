/**
 * Dedicated module worker that parses and gunzips `.cvol` v2/v3 payloads off the main thread.
 */

import { decodeCvol, type DecodedNebulaVolume } from './nebula-volume-format';

export interface CvolDecodeRequest {
  readonly id: number;
  readonly buffer: ArrayBuffer;
}

export interface CvolDecodeResponse {
  readonly id: number;
  readonly decoded?: DecodedNebulaVolume;
  readonly error?: string;
}

interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<CvolDecodeRequest>) => void): void;
}

const workerScope = globalThis as unknown as WorkerScopeLike;

workerScope.addEventListener('message', (event: MessageEvent<CvolDecodeRequest>) => {
  const { id, buffer } = event.data;
  void decodeCvol(buffer)
    .then((decoded) => {
      const transfers = new Set<ArrayBuffer>();
      transfers.add(decoded.volumeData.buffer as ArrayBuffer);
      if (decoded.tintData) transfers.add(decoded.tintData.buffer as ArrayBuffer);
      if (decoded.heroData) transfers.add(decoded.heroData.buffer as ArrayBuffer);
      if (decoded.heroTintData) transfers.add(decoded.heroTintData.buffer as ArrayBuffer);
      if (decoded.splatData) transfers.add(decoded.splatData.buffer as ArrayBuffer);
      const resp: CvolDecodeResponse = { id, decoded };
      workerScope.postMessage(resp, [...transfers]);
    })
    .catch((err: unknown) => {
      const resp: CvolDecodeResponse = {
        id,
        error: err instanceof Error ? err.message : String(err),
      };
      workerScope.postMessage(resp);
    });
});
