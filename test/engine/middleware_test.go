package engine_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MoeForge/moejs"
)

// 按 MagPie 0.1.5070 internal/jsmod 的同一规则编译相对模块。
// 只测试 JS 引擎契约，不启动或修改本机 MagPie。
func load(t *testing.T) (*moejs.Runtime, moejs.Hook) {
	return loadNamed(t, "onProvider")
}

func loadNamed(t *testing.T, name string) (*moejs.Runtime, moejs.Hook) {
	rt, hooks := loadHooks(t, name)
	return rt, hooks[0]
}

func loadHooks(t *testing.T, names ...string) (*moejs.Runtime, []moejs.Hook) {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "xingchiapi.middleware.mjs")
	src, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := moejs.Compile(file, string(src))
	if err != nil {
		t.Fatal(err)
	}
	mods := map[string]*moejs.Module{file: entry}
	module, err := moejs.Link(entry, func(ref moejs.Referrer, spec string) (*moejs.Module, error) {
		if !strings.HasPrefix(spec, "./") && !strings.HasPrefix(spec, "../") {
			return nil, fmt.Errorf("非相对导入 %q", spec)
		}
		from := file
		if ref != nil {
			from = ref.Name()
		}
		path := filepath.Clean(filepath.Join(filepath.Dir(from), filepath.FromSlash(spec)))
		rel, err := filepath.Rel(root, path)
		if err != nil || strings.HasPrefix(rel, "..") {
			return nil, fmt.Errorf("超出插件目录")
		}
		if m, ok := mods[path]; ok {
			return m, nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		m, err := moejs.Compile(path, string(source))
		if err == nil {
			mods[path] = m
		}
		return m, err
	})
	if err != nil {
		t.Fatal(err)
	}
	rt := moejs.NewRuntime(moejs.Options{})
	if err := rt.Load(module); err != nil {
		t.Fatal(err)
	}
	hooks := make([]moejs.Hook, 0, len(names))
	for _, name := range names {
		hook, err := module.Hook(name)
		if err != nil {
			t.Fatal(err)
		}
		hooks = append(hooks, hook)
	}
	return rt, hooks
}

func history(n int, padding string) []byte {
	items := []any{map[string]any{"role": "system", "content": "原始系统指令"}}
	for i := 0; i < n; i++ {
		items = append(items,
			map[string]any{"role": "user", "content": fmt.Sprintf("用户%d%s", i, padding)},
			map[string]any{"role": "assistant", "content": fmt.Sprintf("回答%d", i)})
	}
	items = append(items, map[string]any{"role": "user", "content": "继续"})
	b, _ := json.Marshal(map[string]any{"model": "任意路由别名", "stream": true, "max_output_tokens": 60000, "input": items})
	return b
}

func invoke(t *testing.T, rt *moejs.Runtime, h moejs.Hook, body []byte, provider string) ([]byte, time.Duration) {
	return invokeForProtocol(t, rt, h, body, provider, "responses")
}

func invokeForProtocol(t *testing.T, rt *moejs.Runtime, h moejs.Hook, body []byte, provider, protocol string) ([]byte, time.Duration) {
	t.Helper()
	defer rt.ReleaseCallData()
	// 与宿主相同，250ms 包括 ParseJSON、hook 和序列化。
	start := time.Now()
	timer := time.AfterFunc(250*time.Millisecond, func() { rt.Interrupt(fmt.Errorf("250ms 预算超时")) })
	defer timer.Stop()
	in, err := rt.ParseJSON(body)
	if err != nil {
		t.Fatal(err)
	}
	ctx, err := rt.ParseJSON([]byte(fmt.Sprintf(`{"provider":{"id":%q},"protocol":%q,"options":{},"state":{}}`, provider, protocol)))
	if err != nil {
		t.Fatal(err)
	}
	out, err := rt.Call(h, in, ctx)
	if err != nil {
		t.Fatal(err)
	}
	if out.IsUndefined() {
		return nil, time.Since(start)
	}
	b, err := rt.AppendJSON(nil, out)
	if err != nil {
		t.Fatal(err)
	}
	return b, time.Since(start)
}

func TestMoejsActualHooks(t *testing.T) {
	rt, hook := load(t)
	for _, c := range []struct {
		n       int
		padding string
	}{{94, ""}, {95, ""}, {100, ""}, {100, strings.Repeat("字", 200)}, {1000, ""}} {
		out, elapsed := invoke(t, rt, hook, history(c.n, c.padding), "xingchiapi")
		t.Logf("%d 轮、填充 %d 字符：%v", c.n, len(c.padding), elapsed)
		if c.n < 95 {
			if out != nil {
				t.Fatal("低于阈值必须 undefined")
			}
			continue
		}
		var data struct {
			Input []struct {
				Role string `json:"role"`
			}
			Stream bool `json:"stream"`
			Max    int  `json:"max_output_tokens"`
		}
		if err := json.Unmarshal(out, &data); err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, item := range data.Input {
			if item.Role == "assistant" {
				count++
			}
		}
		expected := c.n - ((c.n-1)/94)*94
		if count != expected || !data.Stream || data.Max != 60000 {
			t.Fatalf("引擎运行结果不符：%d 段, stream=%v, max=%d", count, data.Stream, data.Max)
		}
	}
	out, _ := invoke(t, rt, hook, history(100, ""), "casa")
	if out != nil {
		t.Fatal("不得作用于 CASA")
	}
}

func TestMoejsToolsAndOpaqueTail(t *testing.T) {
	rt, hook := load(t)
	items := []any{map[string]any{"role": "user", "content": "合成工具历史"}}
	for i := 0; i < 100; i++ {
		if i == 99 {
			items = append(items, map[string]any{"type": "reasoning", "summary": []any{}, "encrypted_content": "opaque_current"})
		}
		items = append(items,
			map[string]any{"type": "function_call", "call_id": fmt.Sprint("call_", i), "name": "echo", "arguments": `{ "value" : "保持空格" }`},
			map[string]any{"type": "function_call_output", "call_id": fmt.Sprint("call_", i), "output": "合成结果"})
	}
	items = append(items, map[string]any{"role": "user", "content": "继续"})
	body, _ := json.Marshal(map[string]any{"input": items, "stream": true})
	out, elapsed := invoke(t, rt, hook, body, "xingchiapi")
	t.Logf("100 轮工具含 opaque 原生尾部：%v", elapsed)
	var response struct {
		Input []map[string]any `json:"input"`
	}
	if err := json.Unmarshal(out, &response); err != nil {
		t.Fatal(err)
	}
	count, reasoning := 0, 0
	pending := map[string]bool{}
	for _, item := range response.Input {
		switch item["type"] {
		case "function_call":
			count++
			pending[item["call_id"].(string)] = true
			if item["arguments"] != `{ "value" : "保持空格" }` {
				t.Fatal("参数字符串被改写")
			}
		case "function_call_output":
			id := item["call_id"].(string)
			if !pending[id] {
				t.Fatal("原生后缀有孤立结果")
			}
			delete(pending, id)
		case "reasoning":
			reasoning++
			if item["encrypted_content"] != "opaque_current" {
				t.Fatal("当前推理状态被改写")
			}
		}
	}
	if count != 6 || reasoning != 1 || len(pending) != 0 {
		t.Fatalf("不正确的原生工具后缀：%d/%d/%d", count, reasoning, len(pending))
	}
}

func TestMoejsAgentMessagesLargeHistory(t *testing.T) {
	rt, hook := load(t)
	items := []any{map[string]any{"role": "system", "content": "保留系统约束"}}
	for i := 0; i < 101; i++ {
		items = append(items,
			map[string]any{"type": "agent_message", "author": "/root/child", "recipient": "/root",
				"content": []any{map[string]any{"type": "input_text", "text": strings.Repeat("合成进度", 800)}},
				"internal_chat_message_metadata_passthrough": map[string]any{"synthetic": true}},
			map[string]any{"type": "reasoning", "summary": []any{}, "encrypted_content": "opaque_synthetic"},
			map[string]any{"type": "function_call", "call_id": fmt.Sprint("call_", i), "name": "echo", "arguments": `{ "value": "原字符串" }`},
			map[string]any{"type": "function_call_output", "call_id": fmt.Sprint("call_", i), "output": "合成结果"})
	}
	body, _ := json.Marshal(map[string]any{"input": items, "stream": true})
	out, elapsed := invoke(t, rt, hook, body, "xingchiapi")
	t.Logf("101 段含多代理来信，输入 %d 字节、输出 %d 字节：%v", len(body), len(out), elapsed)
	var response struct {
		Input  []map[string]any `json:"input"`
		Stream bool             `json:"stream"`
	}
	if err := json.Unmarshal(out, &response); err != nil {
		t.Fatal(err)
	}
	agents, calls, results := 0, 0, 0
	for _, item := range response.Input {
		switch item["type"] {
		case "agent_message":
			agents++
			if item["author"] != "/root/child" || item["recipient"] != "/root" {
				t.Fatal("原生子代理身份被改写")
			}
		case "function_call":
			calls++
		case "function_call_output":
			results++
		}
	}
	if agents != 7 || calls != 7 || results != 7 || !response.Stream {
		t.Fatalf("多代理后缀错误 %d/%d/%d/stream=%v", agents, calls, results, response.Stream)
	}
	// 宿主提供 console，但引擎单测故意不注入：旁路警告也不能抛异常。
	items = append([]any{map[string]any{"type": "future_item"}}, items...)
	body, _ = json.Marshal(map[string]any{"input": items, "stream": true})
	if changed, _ := invoke(t, rt, hook, body, "xingchiapi"); changed == nil {
		t.Fatal("未知项应保留原生且其他历史仍归档")
	}
}

func TestMoejsIndependentForksWithNativeState(t *testing.T) {
	rt, hook := load(t)
	for branch := 0; branch < 4; branch++ {
		var base map[string]any
		if err := json.Unmarshal(history(100+branch*30, strings.Repeat("合成", 500)), &base); err != nil {
			t.Fatal(err)
		}
		marker := fmt.Sprint("CHILD_", branch)
		inherited := []any{
			map[string]any{"type": "reasoning", "summary": []any{}, "encrypted_content": "opaque_parent"},
			map[string]any{"type": "function_call", "name": "spawn_agent", "call_id": "parent_pending", "arguments": "{}"},
			map[string]any{"role": "developer", "content": marker},
			map[string]any{"type": "web_search_call", "status": "completed", "action": map[string]any{"type": "search", "query": "合成搜索"}},
			map[string]any{"type": "tool_search_call", "call_id": "discovery", "status": "completed", "execution": "client", "arguments": map[string]any{"query": "合成工具"}},
			map[string]any{"type": "tool_search_output", "call_id": "discovery", "status": "completed", "execution": "client", "tools": []any{map[string]any{"type": "namespace", "name": "synthetic", "tools": []any{}}}},
		}
		base["input"] = append(inherited, base["input"].([]any)...)
		body, _ := json.Marshal(base)
		out, elapsed := invoke(t, rt, hook, body, "xingchiapi")
		t.Logf("独立子代理 %d，输入 %d 字节：%v", branch, len(body), elapsed)
		var result struct {
			Input []map[string]any `json:"input"`
		}
		if err := json.Unmarshal(out, &result); err != nil {
			t.Fatal(err)
		}
		pending, searchOutput := 0, 0
		for _, item := range result.Input {
			if item["call_id"] == "parent_pending" {
				pending++
			}
			if item["type"] == "tool_search_output" {
				searchOutput++
			}
		}
		if pending != 1 || searchOutput != 1 || !strings.Contains(string(out), marker) {
			t.Fatal("父级调用、搜索定义或子代理标识丢失")
		}
	}
}

func TestMoejsCompactedGoalContext(t *testing.T) {
	rt, hook := load(t)
	var body map[string]any
	if err := json.Unmarshal(history(101, strings.Repeat("合成", 1600)), &body); err != nil {
		t.Fatal(err)
	}
	context := map[string]any{"type": "function_call_output", "id": "fco_synthetic_goal", "name": "goal_objective", "namespace": "agent", "output": "合成 Goal 上下文"}
	state := map[string]any{"type": "compaction", "encrypted_content": "offline_state_only"}
	body["input"] = append([]any{state, context}, body["input"].([]any)...)
	input, _ := json.Marshal(body)
	out, elapsed := invoke(t, rt, hook, input, "xingchiapi")
	t.Logf("压缩后 Goal 具名上下文，输入 %d 字节：%v", len(input), elapsed)
	var result struct {
		Input []map[string]any `json:"input"`
	}
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	contexts, compactions, runs := 0, 0, 0
	for _, item := range result.Input {
		if item["id"] == "fco_synthetic_goal" {
			contexts++
			if _, exists := item["call_id"]; exists || item["output"] != "合成 Goal 上下文" {
				t.Fatal("上下文被伪造成工具结果或正文被修改")
			}
		}
		if item["type"] == "compaction" {
			compactions++
		}
		if item["role"] == "assistant" {
			runs++
		}
	}
	if contexts != 1 || compactions != 1 || runs != 7 {
		t.Fatalf("Goal 原生状态或归档段数不符：%d/%d/%d", contexts, compactions, runs)
	}
}

func TestMoejsMultimodalToolPairs(t *testing.T) {
	rt, hook := load(t)
	items := []any{
		map[string]any{"role": "user", "content": "合成图片工具验收"},
		map[string]any{"type": "function_call_output", "id": "fco_synthetic_goal", "name": "goal_objective", "namespace": "agent", "output": "合成Goal"},
	}
	image := "data:image/png;base64," + strings.Repeat("A", 1500000)
	for i := 0; i < 100; i++ {
		var output any = "合成结果"
		if i == 0 || i == 3 {
			output = []any{map[string]any{"type": "input_image", "image_url": image, "detail": "low"}}
			image = "data:image/png;base64,offline_only"
		}
		items = append(items,
			map[string]any{"type": "function_call", "call_id": fmt.Sprint("call_", i), "name": "echo", "arguments": `{ "value" : "保持参数原文" }`},
			map[string]any{"type": "function_call_output", "call_id": fmt.Sprint("call_", i), "output": output})
	}
	items = append(items, map[string]any{"role": "user", "content": "继续"})
	body, _ := json.Marshal(map[string]any{"input": items, "stream": true})
	out, elapsed := invoke(t, rt, hook, body, "xingchiapi")
	t.Logf("两条图片结果与Goal，输入%d字节：%v", len(body), elapsed)
	var result struct{ Input []map[string]any }
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	calls, images := 0, 0
	pending := map[string]bool{}
	for _, item := range result.Input {
		if item["type"] == "function_call" {
			calls++
			pending[item["call_id"].(string)] = true
			if item["arguments"] != `{ "value" : "保持参数原文" }` {
				t.Fatal("工具参数原文被修改")
			}
		}
		if item["type"] == "function_call_output" {
			if blocks, ok := item["output"].([]any); ok {
				images++
				if !pending[item["call_id"].(string)] || blocks[0].(map[string]any)["type"] != "input_image" {
					t.Fatal("图片结果与原生调用断开")
				}
			}
			if id, ok := item["call_id"].(string); ok {
				delete(pending, id)
			}
		}
	}
	if calls != 6 || images != 0 || len(pending) != 0 {
		t.Fatalf("原生工具链结果不符：%d/%d/%d", calls, images, len(pending))
	}
}

func TestMoejsLargeFullHistory(t *testing.T) {
	rt, hook := load(t)
	body := history(100, strings.Repeat("字", 55000))
	out, elapsed := invoke(t, rt, hook, body, "xingchiapi")
	t.Logf("550万UTF-16字符、输入%d字节、输出%d字节，解析+钩子+编码：%v", len(body), len(out), elapsed)
	if len(out) == 0 {
		t.Fatal("大输入不得旁路")
	}
	var value struct{ Input []map[string]any }
	if err := json.Unmarshal(out, &value); err != nil {
		t.Fatal(err)
	}
	runs := 0
	for _, item := range value.Input {
		if item["role"] == "assistant" {
			runs++
		}
	}
	if runs != 6 {
		t.Fatalf("大输入归档段数错误：%d", runs)
	}
}
