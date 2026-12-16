// 本文件定义媒体预览对象键的受管别名解析、原图-预览图从属校验，以及供 SQL 查询复用的受管预览键展开子查询。
// 上下游交互：Go 侧 ownedPreviewKey/validPreviewSet 供 media_delete_outbox.go 与媒体归一化逻辑校验预览集完整性；
// SQL 常量 previewAssetKeys 供发布媒体与群组图片引用查询在数据库层按完全等价规则匹配原图/中等图/缩略图。
package server

import "strings"

// previewAliasKey 从用户或数据库中的 URL 提取受管对象键：先去除首尾空白与 ?/# 尾部参数，
// 优先识别群组图片别名路径再回退到通用 mediaManagedKey，仅放行群组图及 posts/private/temp 命名空间键。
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
// ownedPreviewKey 判定预览对象键 key（kind 为 "thumb" 或 "medium"）是否严格隶属于原图键 original；
// 仅允许 posts/ 命名空间，同时兼容分片上传（posts/b13/v1/.../original -> .../<kind>.jpg）与普通上传（<original>.<kind>.jpg）。
func ownedPreviewKey(original, key, kind string) bool {
	if !strings.HasPrefix(original, "posts/") {
		return false
	}
	if strings.HasPrefix(original, "posts/b13/v1/") && strings.HasSuffix(original, "/original") {
		return key == strings.TrimSuffix(original, "original")+kind+".jpg"
	}
	return key == original+"."+kind+".jpg"
}

// validPreviewSet 校验一条媒体记录的预览元数据是否完整合法：
// BlurHash 必须为 28 位合法 Base83 字符串，且缩略图键与中等图键都严格归属同一原图键。
func validPreviewSet(original, thumb, medium, hash string) bool {
	return len(hash) == 28 && strings.Trim(hash, previewAlphabet) == "" &&
		ownedPreviewKey(original, thumb, "thumb") && ownedPreviewKey(original, medium, "medium")
}

// Match managed aliases with the same rules used for original group images.
// Evaluate the existing reference predicates for each owned representation.
// Compare complete keys and the two URL forms written by ordinary and
// multipart uploads. A suffix on an unrelated URL does not prove ownership.
// 以下 SQL 片段与 Go 侧 ownedPreviewKey/validPreviewSet 保持同构约束：
// previewAssetKeys 将所有已就绪公开媒体展开为原图、中等预览图与缩略图三组 (media_id, storage_key, public_url)，
// 供数据库引用及访问校验统一匹配，避免任意无关 URL 借由尾部后缀伪造归属。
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
