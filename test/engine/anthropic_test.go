package engine_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func anthropicHistory(n int, padding string) []byte {
	messages := []any{}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("toolu_%d", i)
		messages = append(messages,
			map[string]any{"role": "user", "content": fmt.Sprintf("合成任务%d%s", i, padding)},
			map[string]any{"role": "assistant", "content": []any{
				map[string]any{"type": "thinking", "thinking": "已完成的历史思考", "signature": "原始历史签名"},
				map[string]any{"type": "tool_use", "id": id, "name": "probe", "input": map[string]any{"n": i}},
			}},
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": id, "content": "已完成"}}},
		)
	}
	messages = append(messages, map[string]any{"role": "user", "content": "继续当前任务"})
	body, _ := json.Marshal(map[string]any{"model": "任意别名", "stream": true, "max_tokens": 64000, "messages": messages,
		"tools":    []any{map[string]any{"name": "probe", "input_schema": map[string]any{"type": "object"}}},
		"thinking": map[string]any{"type": "adaptive"}, "output_config": map[string]any{"effort": "max"}})
	return body
}

func TestMoejsAnthropicHooks(t *testing.T) {
	rt, hook := load(t)
	for _, n := range []int{94, 95, 100, 105, 120, 189, 1000} {
		out, elapsed := invokeForProtocol(t, rt, hook, anthropicHistory(n, ""), "xingchiapi", "anthropic")
		t.Logf("Anthropic %d 段实际引擎：%v", n, elapsed)
		if n < 95 {
			if out != nil {
				t.Fatal("阈值以下不得重写请求")
			}
			continue
		}
		var body struct {
			Messages []struct {
				Role string `json:"role"`
			} `json:"messages"`
			Stream bool              `json:"stream"`
			Max    int               `json:"max_tokens"`
			Tools  []json.RawMessage `json:"tools"`
		}
		if err := json.Unmarshal(out, &body); err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, message := range body.Messages {
			if message.Role == "assistant" {
				count++
			}
		}
		if count != 1 || len(body.Messages) > 5 || !body.Stream || body.Max != 64000 || len(body.Tools) != 1 {
			t.Fatalf("Anthropic 原生字段或段数不符：%+v", body)
		}
	}
	out, _ := invokeForProtocol(t, rt, hook, anthropicHistory(100, ""), "casa", "anthropic")
	if out != nil {
		t.Fatal("Anthropic 不得作用于其他供应商")
	}
}

func TestMoejsAnthropicLargeInput(t *testing.T) {
	rt, hook := load(t)
	body := anthropicHistory(100, strings.Repeat("字", 54500))
	out, elapsed := invokeForProtocol(t, rt, hook, body, "xingchiapi", "anthropic")
	t.Logf("Anthropic 原始%d字节、编码后%d字节：%v", len(body), len(out), elapsed)
	if len(out) == 0 {
		t.Fatal("大输入不应静默旁路")
	}
}
