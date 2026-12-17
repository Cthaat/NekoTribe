import { toV2PagedResult, v2Request, v2RequestData } from './client';
import type { V2PagedResult, V2PageQuery } from '@/types/v2';

export type FeedbackCategory = 'bug' | 'feature' | 'ux' | 'other';
export type FeedbackPlatform = 'web' | 'flutter' | 'api';
export type FeedbackStatus = 'open' | 'acknowledged' | 'resolved';

export interface V2UserFeedbackRecord {
  feedback_id: number;
  user_id: number;
  category: FeedbackCategory;
  subject: string;
  message: string;
  page_path: string | null;
  client_platform: FeedbackPlatform;
  status: FeedbackStatus;
  created_at: string;
}

export interface V2CreateFeedbackPayload {
  category: FeedbackCategory;
  subject: string;
  message: string;
  page_path?: string | null;
  client_platform?: FeedbackPlatform;
}

export async function v2CreateFeedback(
  payload: V2CreateFeedbackPayload
): Promise<V2UserFeedbackRecord> {
  return await v2RequestData<V2UserFeedbackRecord, V2CreateFeedbackPayload>(
    '/api/v2/feedback',
    {
      method: 'POST',
      body: {
        ...payload,
        client_platform: payload.client_platform ?? 'web'
      }
    }
  );
}

export async function v2ListMyFeedback(
  page = 1,
  pageSize = 10,
  signal?: AbortSignal
): Promise<V2PagedResult<V2UserFeedbackRecord>> {
  const response = await v2Request<V2UserFeedbackRecord[], undefined, V2PageQuery>(
    '/api/v2/users/me/feedback',
    {
      method: 'GET',
      query: { page, page_size: pageSize },
      signal
    }
  );
  return toV2PagedResult(response);
}
