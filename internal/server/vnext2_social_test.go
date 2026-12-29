package server

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// Cross-stack fixtures from tests/vnext2-social.test.mjs at Nuxt 1bcb22ed.
const (
	socialFlag = "NEKO_VNEXT2_SOCIAL_ENABLE"
	socialUUID = "e994a7fc-842b-4782-a8ce-41fc49d8de50"
	socialKey1 = "posts/images/1/2026/12/" + socialUUID + ".webp"
	socialKey2 = "posts/b13/v1/1/22/" + socialUUID + "/original"
	socialURL1 = "/storage/" + socialKey1
	socialURL2 = "/storage/" + socialKey2
)

type socialReactionKey struct {
	post, user int64
	emoji      string
}

type socialMemory struct {
	mu sync.Mutex
	socialMemoryTx
	transactions int
	beforeRun    func()
	failCommit   bool
}

type socialMemoryTx struct {
	now         time.Time
	accounts    map[int64]SocialAccount
	blocks      map[[2]int64]bool
	posts       map[int64]SocialPost
	assets      map[string]CoverAsset
	profiles    map[int64]SocialProfile
	rows        map[socialReactionKey]bool
	releases    []CoverRelease
	writes      int
	assetReads  *int
	failRelease bool
}

func socialFixture(t *testing.T) (VNext2Social, *socialMemory) {
	t.Helper()
	t.Setenv(socialFlag, "1")
	r := &socialMemory{socialMemoryTx: socialMemoryTx{
		now:      time.Date(2026, 12, 29, 15, 59, 59, 0, time.UTC),
		accounts: map[int64]SocialAccount{}, blocks: map[[2]int64]bool{},
		posts:    map[int64]SocialPost{11: {AuthorID: 1, Kind: "post", CanView: true}, 12: {AuthorID: 1, Kind: "post", CanView: true}},
		profiles: map[int64]SocialProfile{}, assets: map[string]CoverAsset{}, rows: map[socialReactionKey]bool{}, assetReads: new(int),
	}}
	for i := int64(1); i <= 4; i++ {
		r.accounts[i] = SocialAccount{true, "public"}
	}
	for i, key := range []string{socialKey1, socialKey2} {
		r.assets[key] = CoverAsset{CoverIdentity{int64(i + 21), key, "v1"}, 1, "public", "ready", "image", "image/webp"}
	}
	return VNext2Social{Repo: r}, r
}

// Both service instances share this lock. Publish only a successful snapshot.
func (r *socialMemory) Transaction(ctx context.Context, scope SocialScope, run func(SocialTransaction) error) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.transactions++
	if r.beforeRun != nil {
		r.beforeRun()
	}
	tx := r.socialMemoryTx
	tx.profiles = maps.Clone(tx.profiles)
	tx.rows = maps.Clone(tx.rows)
	tx.releases = slices.Clone(tx.releases)
	if err := run(&tx); err != nil {
		return err
	}
	if r.failCommit || ctx.Err() != nil || !scope.Write && tx.writes != r.writes {
		return errors.New("private commit detail")
	}
	r.socialMemoryTx = tx
	return nil
}

func (m *socialMemoryTx) Now() time.Time                          { return m.now }
func (m *socialMemoryTx) Account(id int64) (SocialAccount, error) { return m.accounts[id], nil }
func (m *socialMemoryTx) Blocks(a, b int64) (SocialBlocks, error) {
	return SocialBlocks{m.blocks[[2]int64{a, b}], m.blocks[[2]int64{b, a}]}, nil
}
func (m *socialMemoryTx) Profile(id int64) (SocialProfile, error) { return m.profiles[id], nil }
func (m *socialMemoryTx) MediaByKey(key string) (CoverAsset, error) {
	*m.assetReads++
	return m.assets[key], nil
}
func (m *socialMemoryTx) SetCover(id int64, b *CoverBinding) error {
	p := m.profiles[id]
	p.Cover = b
	m.profiles[id] = p
	m.writes++
	return nil
}
func (m *socialMemoryTx) EnqueueRelease(release CoverRelease) error {
	if m.failRelease {
		return errors.New("sensitive release details")
	}
	m.releases = append(m.releases, release)
	return nil
}
func (m *socialMemoryTx) SetStatus(id int64, b *ProfileStatus) error {
	p := m.profiles[id]
	p.Status = b
	m.profiles[id] = p
	m.writes++
	return nil
}
func (m *socialMemoryTx) Post(_, id int64) (SocialPost, error) { return m.posts[id], nil }
func (m *socialMemoryTx) ReactionRows(post, viewer, author int64) ([]ReactionRow, error) {
	var rows []ReactionRow
	for k := range m.rows {
		if k.post != post {
			continue
		}
		v, _ := m.Blocks(viewer, k.user)
		a, _ := m.Blocks(author, k.user)
		rows = append(rows, ReactionRow{k.user, k.emoji, m.accounts[k.user].Active, v, a})
	}
	return rows, nil
}
func (m *socialMemoryTx) SetReaction(post, user int64, emoji string, present bool) error {
	key := socialReactionKey{post, user, emoji}
	if present {
		m.rows[key] = true
	} else {
		delete(m.rows, key)
	}
	m.writes++
	return nil
}

func socialWantError(t *testing.T, err error, status SocialError) {
	t.Helper()
	if err != status || status.Code() != int(status)*100+1 {
		t.Fatalf("got %v, want %d", err, status)
	}
}

// Exact JSON snapshots from createVNext2Social at 1bcb22ed01d2517d6f42db910b431a228970ce88.
func TestVNext2SocialNuxtSnapshots(t *testing.T) {
	s, _ := socialFixture(t)
	ctx := t.Context()
	view, err := s.GetProfile(ctx, 2, 1)
	body, marshalErr := json.Marshal(view)
	if err != nil || marshalErr != nil || string(body) != `{"viewer_id":2,"user_id":1,"cover_url":null,"status":null}` {
		t.Fatal("unexpected empty profile")
	}
	if _, err := s.SetCover(ctx, 1, 1, socialURL2); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetStatus(ctx, 1, 1, ProfileStatus{"🎧", "听歌中", "2026-12-29T16:00:00Z"}); err != nil {
		t.Fatal(err)
	}
	view, err = s.GetProfile(ctx, 2, 1)
	body, marshalErr = json.Marshal(view)
	const profile = `{"viewer_id":2,"user_id":1,"cover_url":"` + socialURL2 + `","status":{"emoji":"🎧","text":"听歌中","expiresAt":"2026-12-29T16:00:00.000Z"}}`
	if err != nil || marshalErr != nil || string(body) != profile {
		t.Fatal("profile differs from Nuxt")
	}
	if _, err := s.AddReaction(ctx, 3, 11, "❤️"); err != nil {
		t.Fatal(err)
	}
	result, err := s.AddReaction(ctx, 2, 11, "❤️")
	body, marshalErr = json.Marshal(result)
	const reactions = `{"viewer_id":2,"post_id":11,"reactions":[` +
		`{"emoji":"👍","count":0,"reacted_by_me":false},{"emoji":"❤️","count":2,"reacted_by_me":true},` +
		`{"emoji":"😂","count":0,"reacted_by_me":false},{"emoji":"😮","count":0,"reacted_by_me":false},` +
		`{"emoji":"😢","count":0,"reacted_by_me":false},{"emoji":"🎉","count":0,"reacted_by_me":false}]}`
	if err != nil || marshalErr != nil || string(body) != reactions {
		t.Fatal("reaction summary differs from Nuxt")
	}
}

func TestVNext2SocialGate(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	wantDisabled := func(err error) {
		t.Helper()
		e, ok := err.(SocialError)
		if !ok || e != 404 || e.Code() != 40401 || e.Error() != "资源不存在" {
			t.Fatalf("disabled response differs from Nuxt: %v", err)
		}
	}
	for _, flag := range []string{"", "0", "true", " 1", "1 ", "01"} {
		t.Setenv(socialFlag, flag)
		_, err := s.GetProfile(ctx, 0, 0)
		wantDisabled(err)
		_, err = s.SetCover(ctx, 1, 1, socialURL1)
		wantDisabled(err)
		_, err = s.RemoveCover(ctx, 1, 1)
		wantDisabled(err)
		_, err = s.SetStatus(ctx, 1, 1, ProfileStatus{})
		wantDisabled(err)
		_, err = s.RemoveStatus(ctx, 1, 1)
		wantDisabled(err)
		_, err = s.GetReactions(ctx, 2, 11)
		wantDisabled(err)
		_, err = s.AddReaction(ctx, 2, 11, "👍")
		wantDisabled(err)
		_, err = s.RemoveReaction(ctx, 2, 11, "👍")
		wantDisabled(err)
	}
	if r.transactions != 0 {
		t.Fatal("disabled operation accessed storage")
	}
	t.Setenv(socialFlag, "1")
	r.beforeRun = func() { t.Setenv(socialFlag, "0") }
	_, err := s.SetCover(ctx, 1, 1, socialURL1)
	wantDisabled(err)
	if r.writes != 0 || *r.assetReads != 0 {
		t.Fatal("feature revocation ignored after lock")
	}
}

func TestVNext2SocialAccountVisibility(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	_, err := s.GetProfile(ctx, 0, 1)
	socialWantError(t, err, 401)
	_, err = s.GetReactions(ctx, 1, maxSocketID+1)
	socialWantError(t, err, 400)
	_, err = s.SetCover(ctx, 2, 1, socialURL1)
	socialWantError(t, err, 403)
	_, err = s.RemoveStatus(ctx, 2, 1)
	socialWantError(t, err, 403)
	r.accounts[4] = SocialAccount{}
	_, err = s.AddReaction(ctx, 4, 11, "👍")
	socialWantError(t, err, 401)
	if r.writes != 0 {
		t.Fatal("unauthorized write")
	}
	for _, relation := range []string{"private", "inactive", "incoming", "outgoing"} {
		t.Run(relation, func(t *testing.T) {
			s, r := socialFixture(t)
			switch relation {
			case "private":
				r.accounts[1] = SocialAccount{true, "private"}
				if _, err := s.SetCover(ctx, 1, 1, socialURL1); err != nil {
					t.Fatal(err)
				}
			case "inactive":
				r.accounts[1] = SocialAccount{}
			case "incoming":
				r.blocks[[2]int64{1, 2}] = true
			case "outgoing":
				r.blocks[[2]int64{2, 1}] = true
			}
			profile, err := s.GetProfile(ctx, 2, 1)
			socialWantError(t, err, 404)
			if profile != (ProfileView{}) {
				t.Fatal("leaked invisible profile")
			}
			_, err = s.GetReactions(ctx, 2, 11)
			socialWantError(t, err, 404)
			_, err = s.AddReaction(ctx, 2, 11, "🎉")
			socialWantError(t, err, 404)
		})
	}
}

func TestVNext2SocialCoverLifecycle(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	view, err := s.GetProfile(ctx, 2, 1)
	if err != nil || view.CoverURL != nil || view.Status != nil {
		t.Fatal("missing profile defaults")
	}
	for _, url := range []string{socialURL1, socialURL1, socialURL2, socialURL2} {
		view, err = s.SetCover(ctx, 1, 1, url)
		if err != nil || view.CoverURL == nil || *view.CoverURL != url {
			t.Fatal("failed cover write")
		}
	}
	if r.writes != 2 || len(r.releases) != 1 {
		t.Fatal("non-idempotent cover replacement")
	}
	old := *r.profiles[1].Cover
	asset := r.assets[socialKey2]
	asset.ObjectVersion = "v2"
	r.assets[socialKey2] = asset
	view, err = s.GetProfile(ctx, 2, 1)
	if err != nil || view.CoverURL != nil {
		t.Fatal("stale version exposed")
	}
	if _, err = s.SetCover(ctx, 1, 1, socialURL2); err != nil {
		t.Fatal(err)
	}
	next := *r.profiles[1].Cover
	for range 2 {
		if view, err = s.RemoveCover(ctx, 1, 1); err != nil || view.CoverURL != nil {
			t.Fatal("failed cover removal")
		}
	}
	if r.writes != 4 || len(r.releases) != 3 || r.releases[0].CoverIdentity != r.assets[socialKey1].CoverIdentity ||
		r.releases[1].CoverBinding != old || r.releases[2].CoverBinding != next {
		t.Fatal("wrong release identity")
	}
	seen := map[string]bool{}
	for _, cmd := range r.releases {
		if cmd.Kind != "release-profile-cover-if-unreferenced" || cmd.OwnerID != 1 || !uploadUUID.MatchString(cmd.BindingID) || seen[cmd.BindingID] {
			t.Fatal("invalid binding release")
		}
		seen[cmd.BindingID] = true
	}
}

func TestVNext2SocialCoverRollback(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	if _, err := s.SetCover(ctx, 1, 1, socialURL1); err != nil {
		t.Fatal(err)
	}
	r.failRelease = true
	_, err := s.SetCover(ctx, 1, 1, socialURL2)
	socialWantError(t, err, 503)
	_, err = s.RemoveCover(ctx, 1, 1)
	socialWantError(t, err, 503)
	if r.profiles[1].Cover.StorageKey != socialKey1 || len(r.releases) != 0 || r.writes != 1 {
		t.Fatal("partial change committed")
	}
}

func TestVNext2SocialCoverValidation(t *testing.T) {
	s, r := socialFixture(t)
	for _, url := range []string{
		"", "http://169.254.169.254/", "https://cdn.example" + socialURL1, "//host" + socialURL1, "data:image/png;base64,AAAA", "javascript:alert(1)",
		"/api/v2/media/21/content", "/storage/private/post/" + socialKey1, "/storage/../" + socialKey1, "/storage/%2e%2e/" + socialKey1,
		socialURL1 + "?key=1", socialURL1 + "#x", socialURL1 + "\n", socialURL1 + ".thumb.jpg", strings.Replace(socialURL1, "/1/", "/2/", 1),
		strings.Replace(socialURL1, "/images/", "\\images\\", 1), strings.Replace(socialURL1, "webp", "svg", 1), strings.Replace(socialURL2, "original", "medium.jpg", 1),
		strings.Replace(socialURL1, "/12/", "/13/", 1), strings.Replace(socialURL1, "4782", "1782", 1), strings.Replace(socialURL1, "posts/", "groups/", 1),
	} {
		_, err := s.SetCover(t.Context(), 1, 1, url)
		socialWantError(t, err, 400)
	}
	if *r.assetReads != 0 {
		t.Fatal("unsafe URL reached media lookup")
	}
	if _, err := s.SetCover(t.Context(), 1, 1, socialURL2); err != nil {
		t.Fatal(err)
	}
	original := r.assets[socialKey2]
	for _, edit := range []func(*CoverAsset){
		func(a *CoverAsset) { a.OwnerID = 2 }, func(a *CoverAsset) { a.AccessScope = "chat" }, func(a *CoverAsset) { a.AccessScope = "post" },
		func(a *CoverAsset) { a.MIMEType = "image/svg+xml" }, func(a *CoverAsset) { a.MediaType = "video" }, func(a *CoverAsset) { a.Status = "deleted" },
		func(a *CoverAsset) { a.MediaID = 21 }, func(a *CoverAsset) { a.StorageKey = socialKey1 }, func(a *CoverAsset) { a.ObjectVersion = "" },
	} {
		bad := original
		edit(&bad)
		r.assets[socialKey2] = bad
		_, err := s.SetCover(t.Context(), 1, 1, socialURL2)
		socialWantError(t, err, 404)
		if view, err := s.GetProfile(t.Context(), 2, 1); err != nil || view.CoverURL != nil {
			t.Fatal("invalid image visible")
		}
	}
}

func TestVNext2SocialStatus(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	in := ProfileStatus{"🎧", "  Cafe\u0301\n\t a@example.org\u202e 12345678  ", "2026-12-29T16:00:00Z"}
	want := ProfileStatus{"🎧", "Café *** ***", "2026-12-29T16:00:00.000Z"}
	for range 2 {
		view, err := s.SetStatus(ctx, 1, 1, in)
		if err != nil || view.Status == nil || *view.Status != want {
			t.Fatal("wrong status normalization")
		}
	}
	if r.writes != 1 {
		t.Fatal("status replay wrote twice")
	}
	r.now = r.now.In(time.FixedZone("UTC+8", 8*3600)).Add(999 * time.Millisecond)
	view, err := s.GetProfile(ctx, 2, 1)
	if err != nil || view.Status == nil || *view.Status != want {
		t.Fatal("status expired early")
	}
	r.now = r.now.Add(time.Millisecond)
	view, err = s.GetProfile(ctx, 2, 1)
	if err != nil || view.Status != nil {
		t.Fatal("expired status leaked")
	}
	for range 2 {
		if _, err = s.RemoveStatus(ctx, 1, 1); err != nil {
			t.Fatal(err)
		}
	}
	if r.writes != 2 {
		t.Fatal("redundant status removal")
	}
	for _, emoji := range []string{"😊", "☕", "🎧", "💻", "📚", "🌙", "🎮", "💤"} {
		in = ProfileStatus{emoji, strings.Repeat("🐈", 40), r.now.UTC().Add(24 * time.Hour).Format(socialUTCMillis)}
		if _, err = s.SetStatus(ctx, 1, 1, in); err != nil {
			t.Fatal("valid TTL or emoji denied")
		}
	}
}

func TestVNext2SocialInvalidStatus(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	for _, expiry := range []string{
		"2026-12-29T15:59:59Z", "2026-12-29T15:59:58Z", "2026-12-30T15:59:59.001Z", "2026-12-29T16:00:00+00:00",
		"2026-12-29T16:00:00", "2026-12-29T24:00:00Z", "2026-12-29T16:00:60Z", "2026-12-29T16:00:00.1Z", "2026-12-29T16:00:00,123Z",
	} {
		_, err := s.SetStatus(ctx, 1, 1, ProfileStatus{"🎧", "听歌中", expiry})
		socialWantError(t, err, 400)
	}
	for _, text := range []string{"\u202e\u0000 ", strings.Repeat("猫", 41), "\xff", "<script>", "Bearer secret", "token=secret", "-----BEGIN PRIVATE KEY-----", "https://example.com",
		"CoOkIe\t:abc", "API_KEY=abc", "passWord = abc", strings.Repeat(" ", 511) + "🐈"} {
		_, err := s.SetStatus(ctx, 1, 1, ProfileStatus{"🎧", text, "2026-12-29T16:00:00Z"})
		socialWantError(t, err, 400)
	}
	for _, emoji := range []string{"a", "👍👍", "🎧\u200d", "<img>", "😇", "❤️‍🔥", "❤"} {
		_, err := s.SetStatus(ctx, 1, 1, ProfileStatus{emoji, "听歌中", "2026-12-29T16:00:00Z"})
		socialWantError(t, err, 400)
		_, err = s.AddReaction(ctx, 2, 11, emoji)
		socialWantError(t, err, 400)
		_, err = s.RemoveReaction(ctx, 2, 11, emoji)
		socialWantError(t, err, 400)
	}
	r.now = time.Date(2026, 2, 28, 23, 0, 0, 0, time.UTC)
	_, err := s.SetStatus(ctx, 1, 1, ProfileStatus{"🎧", "ok", "2026-02-29T01:00:00Z"})
	socialWantError(t, err, 400)
	if r.writes != 0 {
		t.Fatal("invalid status or reaction persisted")
	}
}

func TestVNext2SocialOrdinaryPosts(t *testing.T) {
	s, r := socialFixture(t)
	for _, p := range []SocialPost{{}, {1, "chat", false, true}, {1, "post", true, true}, {1, "post", false, false}, {0, "post", false, true}} {
		r.posts[11] = p
		_, err := s.AddReaction(t.Context(), 2, 11, "👍")
		socialWantError(t, err, 404)
		_, err = s.GetReactions(t.Context(), 2, 11)
		socialWantError(t, err, 404)
	}
	if r.writes != 0 {
		t.Fatal("wrote inaccessible reaction")
	}
}

func TestVNext2SocialReactionVisibility(t *testing.T) {
	s, r := socialFixture(t)
	ctx := t.Context()
	for _, id := range []int64{2, 3, 4} {
		if _, err := s.AddReaction(ctx, id, 11, "❤️"); err != nil {
			t.Fatal(err)
		}
	}
	check := func(count int64) {
		t.Helper()
		view, err := s.GetReactions(ctx, 2, 11)
		if err != nil || view.Reactions[1] != (PostReaction{"❤️", count, true}) {
			t.Fatal("wrong visible count")
		}
		for i, emoji := range []string{"👍", "❤️", "😂", "😮", "😢", "🎉"} {
			if view.Reactions[i].Emoji != emoji || (i != 1 && view.Reactions[i].Count != 0) {
				t.Fatal("wrong reaction order")
			}
		}
		body, err := json.Marshal(view)
		if err != nil || strings.Contains(string(body), "user_id") || strings.Contains(string(body), "author") {
			t.Fatal("reactor identities leaked")
		}
	}
	check(3)
	for _, edge := range [][2]int64{{2, 3}, {3, 2}, {1, 3}, {3, 1}} {
		r.blocks[edge] = true
		check(2)
		delete(r.blocks, edge)
		check(3)
	}
	r.accounts[3] = SocialAccount{}
	check(2)
	r.failCommit = true
	view, err := s.RemoveReaction(ctx, 2, 11, "❤️")
	socialWantError(t, err, 503)
	if view != (PostReactions{}) || len(r.rows) != 3 {
		t.Fatal("returned uncommitted results")
	}
}

func TestVNext2SocialConcurrentReactions(t *testing.T) {
	first, r := socialFixture(t)
	services := [2]VNext2Social{first, {Repo: r}}
	ctx := t.Context()
	race := func(add bool) {
		var wg sync.WaitGroup
		for i := range 16 {
			wg.Go(func() {
				api := services[i%2]
				mutate, want := api.RemoveReaction, int64(0)
				if add {
					mutate, want = api.AddReaction, 1
				}
				view, err := mutate(ctx, 2, 11, "👍")
				if err != nil || view.Reactions[0] != (PostReaction{"👍", want, add}) {
					t.Error("non-idempotent reaction")
				}
			})
		}
		wg.Wait()
	}
	race(true)
	if r.writes != 1 {
		t.Fatal("duplicate insert")
	}
	results := make(chan error, 5)
	for i, emoji := range []string{"❤️", "😂", "😮", "😢", "🎉"} {
		go func() { _, err := services[i%2].AddReaction(ctx, 2, 11, emoji); results <- err }()
	}
	added := 0
	for range 5 {
		if err := <-results; err == nil {
			added++
		} else {
			socialWantError(t, err, 409)
		}
	}
	if added != 2 || r.writes != 3 || len(r.rows) != 3 {
		t.Fatal("quota race")
	}
	race(true)
	race(false)
	if r.writes != 4 || len(r.rows) != 2 {
		t.Fatal("duplicate removal or replay at quota")
	}
	for _, pair := range [][2]int64{{2, 11}, {2, 12}, {3, 11}} {
		if _, err := first.AddReaction(ctx, pair[0], pair[1], "👍"); err != nil {
			t.Fatal("quota not scoped or restored")
		}
	}
	if len(r.rows) != 5 {
		t.Fatal("unexpected membership count")
	}
}
