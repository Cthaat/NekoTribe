import { multipartHandler } from '../services/v2/multipart';
import { completeUpload } from '../services/v2/multipart-complete';
export default multipartHandler(completeUpload,'media uploaded');
