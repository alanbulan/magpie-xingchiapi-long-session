package engine_test

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestMoejsProviderScope(t *testing.T) {
	rt, hook := load(t)
	for _, protocol := range []string{"responses", "anthropic"} {
		body := history(100, "")
		if protocol == "anthropic" {
			body = anthropicHistory(100, "")
		}
		original := append([]byte(nil), body...)
		var expected []byte
		for _, provider := range []string{"xingchiapi", "omini", "chatflow"} {
			out, elapsed := invokeForProtocol(t, rt, hook, body, provider, protocol)
			t.Logf("%s / %s 实际引擎：%v", provider, protocol, elapsed)
			if len(out) == 0 {
				t.Fatalf("%s / %s 没有执行归档", provider, protocol)
			}
			if expected == nil {
				expected = out
			} else if !bytes.Equal(expected, out) {
				t.Fatal("同一历史在三家供应商的归档结果应一致")
			}
			var before, after map[string]json.RawMessage
			if err := json.Unmarshal(body, &before); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(out, &after); err != nil {
				t.Fatal(err)
			}
			key := "input"
			if protocol == "anthropic" {
				key = "messages"
			}
			delete(before, key)
			delete(after, key)
			a, _ := json.Marshal(before)
			b, _ := json.Marshal(after)
			if !bytes.Equal(a, b) || !bytes.Equal(body, original) {
				t.Fatal("归档不得修改其他字段或原始请求")
			}
		}
		for _, provider := range []string{"casa", "omni", "Omini", "omini2", "chatflow2", "Chatflow", "xingchiapi2", ""} {
			if out, _ := invokeForProtocol(t, rt, hook, body, provider, protocol); out != nil {
				t.Fatalf("不应处理 %s / %s", provider, protocol)
			}
		}
		for _, provider := range []string{"omini", "chatflow"} {
			for _, other := range []string{"chat", "gemini", ""} {
				if out, _ := invokeForProtocol(t, rt, hook, body, provider, other); out != nil {
					t.Fatalf("%s 不应处理 %s 协议", provider, other)
				}
			}
		}
	}
}
