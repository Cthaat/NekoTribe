package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const partSize int64 = 8388608

func partBytes(size int64, number int) int64 { return min(partSize, size-int64(number-1)*partSize) }
func partCount(size int64) int               { return int((size + partSize - 1) / partSize) }
func canonicalQuery(values url.Values) string {
	type field struct{ key, value string }
	var fields []field
	escape := func(s string) string { return strings.ReplaceAll(s3Path(s), "/", "%2F") }
	for k, vs := range values {
		for _, v := range vs {
			fields = append(fields, field{escape(k), escape(v)})
		}
	}
	sort.Slice(fields, func(i, j int) bool {
		if fields[i].key != fields[j].key {
			return fields[i].key < fields[j].key
		}
		return fields[i].value < fields[j].value
	})
	pairs := make([]string, len(fields))
	for i, f := range fields {
		pairs[i] = f.key + "=" + f.value
	}
	return strings.Join(pairs, "&")
}
func (s *s3Storage) signCanonical(stamp, canonical string) (string, string) {
	day := stamp[:8]
	scope := day + "/" + s.region + "/s3/aws4_request"
	signing := s3HMAC(s3HMAC(s3HMAC(s3HMAC([]byte("AWS4"+s.secretKey), day), s.region), "s3"), "aws4_request")
	digest := sha256.Sum256([]byte(canonical))
	return scope, hex.EncodeToString(s3HMAC(signing, "AWS4-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+hex.EncodeToString(digest[:])))
}

func (s *s3Storage) objectURL(key string) url.URL {
	u := s.endpoint
	u.Path = "/" + s.bucket + "/" + key
	u.RawPath = s3Path(u.Path)
	return u
}
func (s *s3Storage) signedPart(key, upload string, part int, length int64, start time.Time, ttl int64) string {
	stamp := start.UTC().Format("20060102T150405Z")
	u := s.objectURL(key)
	q := url.Values{"partNumber": {strconv.Itoa(part)}, "uploadId": {upload},
		"X-Amz-Algorithm": {"AWS4-HMAC-SHA256"}, "X-Amz-Credential": {s.accessKey + "/" + stamp[:8] + "/" + s.region + "/s3/aws4_request"},
		"X-Amz-Date": {stamp}, "X-Amz-Expires": {strconv.FormatInt(ttl, 10)}, "X-Amz-SignedHeaders": {"content-length;host"}}
	if s.token != "" {
		q.Set("X-Amz-Security-Token", s.token)
	}
	canonical := canonicalQuery(q)
	headers := fmt.Sprintf("content-length:%d\nhost:%s\n", length, u.Host)
	_, sig := s.signCanonical(stamp, strings.Join([]string{"PUT", u.RawPath, canonical, headers, "content-length;host", "UNSIGNED-PAYLOAD"}, "\n"))
	u.RawQuery = canonical + "&X-Amz-Signature=" + sig
	return u.String()
}

// Server calls can address only keys derived from the authoritative session.
func (s *s3Storage) objectRequest(ctx context.Context, method, key string, q url.Values, headers map[string]string, body io.Reader, length int64, digest string) (*http.Response, error) {
	u := s.objectURL(key)
	u.RawQuery = canonicalQuery(q)
	req, e := http.NewRequestWithContext(ctx, method, u.String(), body)
	if e != nil {
		return nil, errMediaStorage
	}
	req.ContentLength = length
	stamp := time.Now().UTC().Format("20060102T150405Z")
	if digest == "" {
		d := sha256.Sum256(nil)
		digest = hex.EncodeToString(d[:])
	}
	signed := map[string]string{"host": u.Host, "x-amz-date": stamp, "x-amz-content-sha256": digest}
	if s.token != "" {
		signed["x-amz-security-token"] = s.token
	}
	for k, v := range headers {
		signed[k] = v
	}
	names := make([]string, 0, len(signed))
	for k := range signed {
		names = append(names, k)
	}
	sort.Strings(names)
	var lines strings.Builder
	for _, k := range names {
		lines.WriteString(k + ":" + signed[k] + "\n")
		if k != "host" {
			req.Header.Set(k, signed[k])
		}
	}
	list := strings.Join(names, ";")
	scope, sig := s.signCanonical(stamp, strings.Join([]string{method, u.RawPath, u.RawQuery, lines.String(), list, digest}, "\n"))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+s.accessKey+"/"+scope+",SignedHeaders="+list+",Signature="+sig)
	req.Header.Set("Accept-Encoding", "identity")
	res, e := s3HTTP.Do(req)
	if e != nil {
		return nil, errMediaStorage
	}
	return res, nil
}
func xmlResult(res *http.Response, root string, out any) error {
	defer res.Body.Close()
	data, e := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if e != nil || len(data) > 1<<20 {
		return errMediaStorage
	}
	var tag struct {
		XMLName xml.Name
		Code    string
	}
	if xml.Unmarshal(data, &tag) != nil {
		return errMediaStorage
	}
	if root == "CompleteMultipartUploadResult" && tag.XMLName.Local == "Error" && (tag.Code == "InvalidPart" || tag.Code == "InvalidPartOrder" || tag.Code == "EntityTooSmall") {
		return claimError(409)
	}
	if res.StatusCode != 200 || tag.XMLName.Local != root || xml.Unmarshal(data, out) != nil {
		return errMediaStorage
	}
	return nil
}
func (s *s3Storage) startUpload(ctx context.Context, key string) (string, error) {
	res, e := s.objectRequest(ctx, "POST", key, url.Values{"uploads": {""}}, nil, nil, 0, "")
	if e != nil {
		return "", e
	}
	var out struct {
		UploadId string
		Key      string
		Bucket   string
	}
	if xmlResult(res, "InitiateMultipartUploadResult", &out) != nil || out.Key != key || out.Bucket != s.bucket || len(out.UploadId) == 0 || len(out.UploadId) > 2048 {
		return "", errMediaStorage
	}
	return out.UploadId, nil
}
func (s *s3Storage) abortUpload(ctx context.Context, key, id string) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	res, e := s.objectRequest(cleanup, "DELETE", key, url.Values{"uploadId": {id}}, nil, nil, 0, "")
	if e == nil {
		res.Body.Close()
		if res.StatusCode == 204 || res.StatusCode == 404 {
			return
		}
	}
	log.Print("multipart abort awaits storage lifecycle")
}
func bytesDigest(b []byte) string { d := sha256.Sum256(b); return hex.EncodeToString(d[:]) }
