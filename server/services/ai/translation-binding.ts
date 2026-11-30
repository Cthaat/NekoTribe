import { createHash } from 'node:crypto';
import type { AiModelSelection } from './model-configuration';
import { parseModelConfigBytes, readModelConfigFile } from './model-source';
import { v2ServiceUnavailable } from '../../utils/auth-entry-errors';

interface ApprovedTextBinding {
  digest: string;
  selection: AiModelSelection;
  credential: string | undefined;
}

// Pin the deployment-approved config bytes and profile. Do not use a last-good
// file revision or any member provider as evidence of translation approval.
export async function approvedTextBinding(profile: string | undefined, approvedDigest: string | undefined): Promise<ApprovedTextBinding> {
  const path = process.env.AI_MODEL_CONFIG_FILE;
  const inline = process.env.AI_MODEL_CONFIG_JSON;
  if (!profile || !approvedDigest || !/^[0-9a-f]{64}$/.test(approvedDigest) || (!path && !inline)) {
    v2ServiceUnavailable();
  }

  try {
    const { bytes, router } = path
      ? await readModelConfigFile(path)
      : parseModelConfigBytes(Buffer.from(inline ?? '', 'utf8'));
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== approvedDigest) v2ServiceUnavailable();
    const selection = router.selectTextProfile(profile);
    const credential = selection.apiKeyEnv === null ? undefined : process.env[selection.apiKeyEnv];
    if (selection.apiKeyEnv !== null && (!credential || !/^[\x21-\x7e]+$/.test(credential))) v2ServiceUnavailable();
    return { digest, selection, credential };
  } catch {
    v2ServiceUnavailable();
  }
}

export async function approvedTranslationBinding() {
  const binding = await approvedTextBinding(process.env.NEKO_NUXT_B23_TRANSLATION_PROFILE,
    process.env.NEKO_NUXT_B23_TRANSLATION_CONFIG_SHA256);
  return { ...binding, generation: process.env.NEKO_B23_TRANSLATION_MODEL_BINDING_GENERATION };
}

export async function recheckTranslationBinding(selected: Awaited<ReturnType<typeof approvedTranslationBinding>>): Promise<void> {
  const current = await approvedTranslationBinding();
  if (current.digest !== selected.digest || current.selection.profileId !== selected.selection.profileId ||
      current.credential !== selected.credential || current.generation !== selected.generation) v2ServiceUnavailable();
}
