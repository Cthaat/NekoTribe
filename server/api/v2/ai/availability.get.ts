import { defineEventHandler, isError } from 'h3';
import { readAIAvailability, readInferenceAvailability, unavailableAIConfiguration } from '~/server/services/ai/availability';
import { privateAiHandler } from '~/server/services/ai/private-http';
import { summarizeAISkills } from '~/server/services/ai/skill-selection';
import { personalWritingAvailability } from '~/server/services/ai/user-provider';

const route = privateAiHandler(readAIAvailability);

export default defineEventHandler(async event => {
  try {
    const result = await route(event);
    if (!result.data) throw unavailableAIConfiguration();
    const modelStatus = await readInferenceAvailability(result.data);
    const anySkill = result.data.writing || result.data.knowledge || result.data.group || result.data.moderation;
    const personal = anySkill ? await personalWritingAvailability(event) : null;
    const inference = personal === null ? modelStatus.inference : {
      knowledge: modelStatus.inference.knowledge || (result.data.knowledge && personal === true),
      writing: personal === true && result.data.writing ? true : personal === false ? false : modelStatus.inference.writing,
      group: modelStatus.inference.group || (result.data.group && personal === true),
      moderation: modelStatus.inference.moderation || (result.data.moderation && personal === true),
    };
    return {
      ...result,
      data: { ...result.data, ...modelStatus, inference,
        skills: summarizeAISkills(result.data) }
    };
  } catch (error) {
    // This read-only endpoint treats connection acquisition/close failures as
    // unavailable configuration. Other v2 routes keep their existing semantics.
    if (isError(error) && error.statusCode === 500) throw unavailableAIConfiguration();
    throw error;
  }
});
