package engine_test

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/MoeForge/moejs"
)

func TestMoejsModelGuard(t *testing.T) {
	rt, hooks := loadHooks(t, "onProvider", "onEvent", "onResponse")
	for _, protocol := range []string{"responses", "anthropic"} {
		for _, provider := range []string{"xingchiapi", "omini", "chatflow"} {
			t.Run(provider+"/"+protocol, func(t *testing.T) {
				newContext := func() moejs.Value {
					cv, err := rt.ParseJSON([]byte(fmt.Sprintf(`{"protocol":%q,"provider":{"id":%q,"model":"gpt-6.1-sol"},"options":{},"state":{}}`, protocol, provider)))
					if err != nil {
						t.Fatal(err)
					}
					body, err := rt.ParseJSON([]byte(`{"input":[],"messages":[]}`))
					if err != nil {
						t.Fatal(err)
					}
					if _, err := rt.Call(hooks[0], body, cv); err != nil {
						t.Fatal(err)
					}
					rt.ReleaseCallData()
					return cv
				}
				call := func(index int, body string, cv moejs.Value) []byte {
					t.Helper()
					timer := time.AfterFunc(50*time.Millisecond, func() { rt.Interrupt(fmt.Errorf("50ms 事件预算超时")) })
					defer timer.Stop()
					defer rt.ReleaseCallData()
					in, err := rt.ParseJSON([]byte(body))
					if err != nil {
						t.Fatal(err)
					}
					out, err := rt.Call(hooks[index], in, cv)
					if err != nil {
						t.Fatal(err)
					}
					if out.IsUndefined() {
						return nil
					}
					encoded, err := rt.AppendJSON(nil, out)
					if err != nil {
						t.Fatal(err)
					}
					return encoded
				}
				start := func(model string) string {
					if protocol == "responses" {
						return fmt.Sprintf(`{"type":"response.created","response":{"model":%q}}`, model)
					}
					return fmt.Sprintf(`{"type":"message_start","message":{"model":%q}}`, model)
				}
				blocked := newContext()
				result := call(1, start("gpt-5.6-luna"), blocked)
				var event struct {
					Type  string `json:"type"`
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(result, &event); err != nil || event.Type != "error" || event.Error.Code != "model_mismatch" {
					t.Fatalf("替代模型未被拒收：%s, %v", result, err)
				}
				if out := call(1, `{"type":"content_block_start","content_block":{"type":"tool_use","name":"never_execute"}}`, blocked); string(out) != "null" {
					t.Fatalf("工具数据泄漏：%s", out)
				}
				// 同一 runtime 的不同请求独立；旧 ctx 被拒状态继续有效。
				recovered := newContext()
				if out := call(1, start("gpt-6.1-sol"), recovered); out != nil {
					t.Fatalf("恢复后仍拒收：%s", out)
				}
				if out := call(1, `{"type":"response.output_text.delta","delta":"原样透传"}`, recovered); out != nil {
					t.Fatalf("匹配流不应改写：%s", out)
				}
				if out := call(1, start("gpt-6.1-sol"), blocked); string(out) != "null" {
					t.Fatalf("不能接回已经拒收的半截流：%s", out)
				}
				whole := newContext()
				if out := call(2, `{"model":"gpt-5.6-luna","output":[{"type":"function_call","name":"never_execute"}]}`, whole); len(out) == 0 || !json.Valid(out) {
					t.Fatalf("整包应替换为错误：%s", out)
				}
			})
		}
	}
}

func TestMoejsResponsePlaceholderFilter(t *testing.T) {
	rt, hooks := loadHooks(t, "onProvider", "onEvent", "onResponse")
	ctx, err := rt.ParseJSON([]byte(`{"protocol":"responses","provider":{"id":"omini","model":"gpt-6-astra"},"options":{"responseModelGuard":false},"state":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	body, err := rt.ParseJSON([]byte(`{"input":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Call(hooks[0], body, ctx); err != nil {
		t.Fatal(err)
	}
	rt.ReleaseCallData()
	call := func(h moejs.Hook, source string) []byte {
		t.Helper()
		defer rt.ReleaseCallData()
		in, err := rt.ParseJSON([]byte(source))
		if err != nil {
			t.Fatal(err)
		}
		out, err := rt.Call(h, in, ctx)
		if err != nil {
			t.Fatal(err)
		}
		if out.IsUndefined() {
			return nil
		}
		encoded, err := rt.AppendJSON(nil, out)
		if err != nil {
			t.Fatal(err)
		}
		return encoded
	}
	if out := call(hooks[1], `{"type":"response.output_item.added","output_index":0,"sub2api_placeholder":true,"item":{"type":"message","id":"msg_subfirst_engine","role":"assistant","content":[]}}`); string(out) != "null" {
		t.Fatalf("占位 added 未过滤：%s", out)
	}
	if out := call(hooks[1], `{"type":"response.output_text.delta","output_index":0,"sub2api_placeholder":true,"item_id":"msg_subfirst_engine","delta":" "}`); string(out) != "null" {
		t.Fatalf("占位 delta 未过滤：%s", out)
	}
	remapped := call(hooks[1], `{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_keep","call_id":"call_keep","name":"keep","arguments":"{}"}}`)
	var tool struct {
		Index int `json:"output_index"`
		Item  struct {
			CallID string `json:"call_id"`
		} `json:"item"`
	}
	if err := json.Unmarshal(remapped, &tool); err != nil || tool.Index != 0 || tool.Item.CallID != "call_keep" {
		t.Fatalf("工具位置或关联未保留：%s, %v", remapped, err)
	}
	filtered := call(hooks[2], `{"id":"resp_marked_engine","model":"gpt-6-astra","output":[{"type":"message","id":"msg_subfirst_engine","role":"assistant","content":[{"type":"output_text","text":" "}]},{"type":"message","id":"msg_keep_engine","role":"assistant","content":[{"type":"output_text","text":"保留"}]}]}`)
	var result struct {
		Output []struct {
			ID string `json:"id"`
		} `json:"output"`
	}
	if err := json.Unmarshal(filtered, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Output) != 1 || result.Output[0].ID != "msg_keep_engine" {
		t.Fatalf("完成包占位未过滤：%s", filtered)
	}

	call(hooks[0], `{"input":[]}`)
	if out := call(hooks[1], `{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_18f00a5df07416a00000baa1","role":"assistant","content":[]}}`); out != nil {
		t.Fatalf("普通空 added 不能预先认定为占位：%s", out)
	}
	for _, delta := range []string{" ", "\u200b"} {
		in := fmt.Sprintf(`{"type":"response.output_text.delta","output_index":0,"item_id":"msg_18f00a5df07416a00000baa1","delta":%q}`, delta)
		if out := call(hooks[1], in); string(out) != "null" {
			t.Fatalf("无标记空白增量未过滤：%s", out)
		}
	}
	if out := call(hooks[1], `{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_18f00a5df07416a00000baa1","role":"assistant","content":[{"type":"output_text","text":" \u200b"}]}}`); string(out) != "null" {
		t.Fatalf("无标记零宽占位未过滤：%s", out)
	}
	if out := call(hooks[1], `{"type":"response.output_text.delta","output_index":1,"item_id":"msg_real_engine","delta":"  \n"}`); string(out) != "null" {
		t.Fatalf("正常正文前的空白应暂存：%s", out)
	}
	prefixed := call(hooks[1], `{"type":"response.output_text.delta","output_index":1,"item_id":"msg_real_engine","delta":"正文"}`)
	var text struct {
		Index int    `json:"output_index"`
		Delta string `json:"delta"`
	}
	if err := json.Unmarshal(prefixed, &text); err != nil || text.Index != 0 || text.Delta != "  \n正文" {
		t.Fatalf("正常正文前缀或输出位置被破坏：%s, %v", prefixed, err)
	}
	filtered = call(hooks[2], `{"id":"resp_regular","output":[{"type":"message","id":"msg_unmarked_engine","role":"assistant","content":[{"type":"output_text","text":" \u200b"}]},{"type":"message","id":"msg_real_engine","role":"assistant","content":[{"type":"output_text","text":"  \n正文"}]}]}`)
	if err := json.Unmarshal(filtered, &result); err != nil || len(result.Output) != 1 || result.Output[0].ID != "msg_real_engine" {
		t.Fatalf("非流式普通 ID 零宽占位未过滤：%s, %v", filtered, err)
	}
}
