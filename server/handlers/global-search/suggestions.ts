import { defineV2Handler } from '../../utils/v2';
import { searchEntry, suggestions } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(suggestions));
