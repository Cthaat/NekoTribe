import { defineEventHandler } from 'h3';
import { handleOgMetaEvent } from '../../services/b32/og-etag';

export default defineEventHandler(event => handleOgMetaEvent(event));
