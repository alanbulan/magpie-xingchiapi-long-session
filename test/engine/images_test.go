package engine_test

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// The async stage is Node/Bun-only; this tests its serialized handoff using
// the same moejs version/budget as the installed gateway, without a provider call.
func TestMoejsImageHandoff(t *testing.T) {
	for _, protocol := range []string{"responses", "anthropic"} {
		t.Run(protocol, func(t *testing.T) {
			original := base64.StdEncoding.EncodeToString(make([]byte, 4517947))
			compressed := base64.StdEncoding.EncodeToString(make([]byte, 768426))
			block := func(data string) any {
				if protocol == "responses" {
					return map[string]any{"type": "input_image", "image_url": "data:image/png;base64," + data, "detail": "high"}
				}
				return map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": data}}
			}
			key := "input"
			if protocol == "anthropic" {
				key = "messages"
			}
			entries := []any{map[string]any{"originalMime": "image/png", "originalData": original, "mime": "image/png", "data": compressed, "bytes": 768426}}
			positions := []any{}
			rows := []any{}
			// Eight occurrences exercise history and a body comparable to the real failed request.
			for i := 0; i < 8; i++ {
				rows = append(rows, map[string]any{"role": "user", "content": []any{block(compressed)}})
				positions = append(positions, map[string]any{"slot": i, "entry": 0})
			}
			body, _ := json.Marshal(map[string]any{"model": "group/arbitrary", "stream": true, key: rows, "__xingchi_image_candidates_v1": map[string]any{"version": 1, "protocol": protocol, "entries": entries, "positions": positions}})
			rt, hook := loadNamed(t, "onRequest")
			out, elapsed := invokeForProtocol(t, rt, hook, body, "", protocol)
			t.Logf("staging %d bytes -> baseline %d bytes, %v", len(body), len(out), elapsed)
			if strings.Contains(string(out), "__xingchi_image_candidates") {
				t.Fatal("handoff leaked")
			}
			if strings.Count(string(out), original) != 8 {
				t.Fatal("originals not restored")
			}
		})
	}
}

func TestMoejsProviderImageCandidates(t *testing.T) {
	for _, protocol := range []string{"responses", "anthropic"} {
		t.Run(protocol, func(t *testing.T) {
			rt, hooks := loadHooks(t, "onRequest", "onProvider")
			original := base64.StdEncoding.EncodeToString(make([]byte, 4517947))
			compressed := base64.StdEncoding.EncodeToString(make([]byte, 768426))
			key := "input"
			var block any = map[string]any{"type": "input_image", "image_url": "data:image/jpeg;base64," + compressed}
			if protocol == "anthropic" {
				key = "messages"
				block = map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/jpeg", "data": compressed}}
			}
			rows := []any{}
			positions := []any{}
			for i := 0; i < 8; i++ {
				rows = append(rows, map[string]any{"role": "user", "content": []any{block}})
				positions = append(positions, map[string]any{"slot": i, "entry": 0})
			}
			stage, _ := json.Marshal(map[string]any{"model": "group/arbitrary", key: rows, "__xingchi_image_candidates_v1": map[string]any{"version": 1, "protocol": protocol, "positions": positions, "entries": []any{map[string]any{"originalMime": "image/png", "originalData": original, "mime": "image/jpeg", "data": compressed, "bytes": 768426}}}})
			ctxJSON, _ := json.Marshal(map[string]any{"protocol": protocol, "options": map[string]any{}, "state": map[string]any{}})
			cv, err := rt.ParseJSON(ctxJSON)
			if err != nil {
				t.Fatal(err)
			}
			in, err := rt.ParseJSON(stage)
			if err != nil {
				t.Fatal(err)
			}
			baseline, err := rt.Call(hooks[0], in, cv)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := rt.AppendJSON(nil, baseline)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Count(string(raw), original) != 8 {
				t.Fatal("baseline lost original images")
			}
			rt.ReleaseCallData()
			for _, id := range []string{"casa", "xingchiapi", "omini", "chatflow", "openai", "omini"} {
				func() {
					start := time.Now()
					timer := time.AfterFunc(250*time.Millisecond, func() { rt.Interrupt(fmt.Errorf("provider image pass exceeded 250ms")) })
					defer timer.Stop()
					pv, e := rt.ParseJSON([]byte(fmt.Sprintf(`{"id":%q}`, id)))
					if e != nil {
						t.Fatal(e)
					}
					realm := rt.Realm()
					if e = realm.SetV(cv, realm.KeyFromGoString("provider"), pv); e != nil {
						t.Fatal(e)
					}
					input, e := rt.ParseJSON(raw)
					if e != nil {
						t.Fatal(e)
					}
					out, e := rt.Call(hooks[1], input, cv)
					if e != nil {
						t.Fatal(e)
					}
					if id == "casa" || id == "openai" {
						if !out.IsUndefined() {
							t.Fatal("non-target changed")
						}
						return
					}
					result, e := rt.AppendJSON(nil, out)
					if e != nil {
						t.Fatal(e)
					}
					if strings.Count(string(result), compressed) != 8 || strings.Contains(string(result), original) || strings.Contains(string(result), "__xingchi_image_candidates") {
						t.Fatal("candidate application or cleanup failed")
					}
					t.Logf("%s %s: input %d bytes -> output %d bytes, %v", id, protocol, len(raw), len(result), time.Since(start))
				}()
				rt.ReleaseCallData()
			}
		})
	}
}
