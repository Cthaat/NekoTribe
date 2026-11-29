package server

import "strings"

func previewAliasKey(policy StorageURLPolicy, value string) string {
	if alias := groupImageAlias.FindStringSubmatch(value); alias != nil {
		return alias[3]
	}
	key, _ := mediaManagedKey(policy, value)
	return key
}
func ownedPreviewKey(original, key, kind string) bool {
	if !strings.HasPrefix(original, "posts/") {
		return false
	}
	if strings.HasPrefix(original, "posts/b13/v1/") && strings.HasSuffix(original, "/original") {
		return key == strings.TrimSuffix(original, "original")+kind+".jpg"
	}
	return key == original+"."+kind+".jpg"
}

// Match managed aliases with the same rules used for original group images.
// Evaluate the existing reference predicates for each owned representation.
const previewThumbKey = `REGEXP_SUBSTR(thumbnail_url,'/(posts/[^?#]+)([?#].*)?$',1,1,'c',1)`
const publishedMedia = ` FROM n_media_assets WHERE status='ready' AND public_url IS NOT NULL AND public_url NOT LIKE '/api/v2/media/%/content' AND (storage_key LIKE 'posts/%' OR storage_key LIKE 'avatars/%')`
const previewAssetKeys = `(SELECT media_id,storage_key,public_url` + publishedMedia + `
 UNION ALL SELECT media_id,medium_storage_key, '/storage/' || medium_storage_key` + publishedMedia + ` AND medium_storage_key IS NOT NULL
 UNION ALL SELECT media_id,` + previewThumbKey + `,thumbnail_url` + publishedMedia + ` AND blurhash IS NOT NULL AND thumbnail_url IS NOT NULL)`
