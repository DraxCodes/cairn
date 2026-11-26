import {
  createMemoryCollector,
  createPerfCollector,
  createSceneStateCollector,
} from './collectors';
import { createScreenshotProvider } from './capture';
import {
  createCopyMarkdownTransport,
  createDevDiskTransport,
  createGeminiSessionTransport,
  createLocalDownloadTransport,
} from './transports';
import {
  createDiagnosticsRegistry,
  type DevBridgeStatus,
  type DiagnosticsRegistry,
} from './types';

export * from './types';
export * from './collectors';
export * from './capture';
export * from './store';
export * from './transports';
export * from './panel';

export function createDefaultDiagnosticsRegistry(devStatus: DevBridgeStatus): DiagnosticsRegistry {
  const registry = createDiagnosticsRegistry();
  registry.registerCollector(createPerfCollector());
  registry.registerCollector(createSceneStateCollector());
  registry.registerCollector(createMemoryCollector());

  registry.registerCaptureProvider(createScreenshotProvider());

  if (devStatus.devBridge) {
    registry.registerTransport(createGeminiSessionTransport(devStatus));
    registry.registerTransport(createDevDiskTransport(devStatus));
  }
  registry.registerTransport(createLocalDownloadTransport());
  registry.registerTransport(createCopyMarkdownTransport());

  return registry;
}
