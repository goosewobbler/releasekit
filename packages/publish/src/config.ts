import {
  configuredRefsMode,
  type LoadOptions,
  loadPublishConfig,
  loadConfig as loadReleaseKitConfig,
} from '@releasekit/config';
import { getDefaultConfig, type PublishConfig, toPublishConfig } from './types.js';

export { getDefaultConfig, type LoadOptions, type PublishConfig, toPublishConfig };

export function loadConfig(options?: LoadOptions): PublishConfig {
  const releaseKitConfig = loadReleaseKitConfig(options);
  return toPublishConfig(loadPublishConfig(options), {
    changelogRefs: configuredRefsMode(releaseKitConfig.notes),
    tagTemplate: releaseKitConfig.version?.tagTemplate,
  });
}
