package server

import "strings"

func previewAliasKey(policy StorageURLPolicy, value string) (string, error) {
	value = strings.TrimFunc(value, jsTrimSpace)
	if end := strings.IndexAny(value, "?#"); end >= 0 {
		value = value[:end]
	}
	var key string
	var err error
	if alias := groupImageAlias.FindStringSubmatch(value); alias != nil {
		key, err = normalizeLocalFileKey(alias[3])
	} else {
		key, err = mediaManagedKey(policy, value)
	}
	if err != nil || groupImageKey.MatchString(key) || strings.HasPrefix(key, "posts/") ||
		strings.HasPrefix(key, "private/") || strings.HasPrefix(key, "temp/") {
		return key, err
	}
	return "", nil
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

func validPreviewSet(original, thumb, medium, hash string) bool {
	return len(hash) == 28 && strings.Trim(hash, previewAlphabet) == "" &&
		ownedPreviewKey(original, thumb, "thumb") && ownedPreviewKey(original, medium, "medium")
}

// Match managed aliases with the same rules used for original group images.
// Evaluate the existing reference predicates for each owned representation.
// Compare complete keys and the two URL forms written by ordinary and
// multipart uploads. A suffix on an unrelated URL does not prove ownership.
const previewStemSQL = `CASE WHEN storage_key LIKE 'posts/b13/v1/%/original' THEN SUBSTR(storage_key,1,LENGTH(storage_key)-8) ELSE storage_key||'.' END`
const previewThumbKey = "(" + previewStemSQL + "||'thumb.jpg')"
const previewSetSQL = ` AND storage_key LIKE 'posts/%' AND LENGTH(blurhash)=28
 AND TRANSLATE(blurhash,'!'||'` + previewAlphabet + `','!') IS NULL
 AND medium_storage_key=(` + previewStemSQL + `||'medium.jpg')
 AND SUBSTR(public_url,-(LENGTH(storage_key)+1))='/'||storage_key
 AND thumbnail_url IN ('/storage/'||` + previewThumbKey + `, SUBSTR(public_url,1,LENGTH(public_url)-LENGTH(storage_key))||` + previewThumbKey + `)`
const publishedMedia = ` FROM n_media_assets WHERE status='ready' AND public_url IS NOT NULL AND public_url NOT LIKE '/api/v2/media/%/content' AND (storage_key LIKE 'posts/%' OR storage_key LIKE 'avatars/%')`
const previewAssetKeys = `(SELECT media_id,storage_key,public_url` + publishedMedia + `
 UNION ALL SELECT media_id,medium_storage_key, '/storage/' || medium_storage_key` + publishedMedia + previewSetSQL + `
 UNION ALL SELECT media_id,` + previewThumbKey + `,thumbnail_url` + publishedMedia + previewSetSQL + `)`
