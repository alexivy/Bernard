// Integration harness in its own temporary Go module; never edits upstream files.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	larkcore "github.com/larksuite/oapi-sdk-go/v3/core"
	larkevent "github.com/larksuite/oapi-sdk-go/v3/event"
	pi "github.com/tasercake/pi-connect/agent/pi"
	"github.com/tasercake/pi-connect/config"
	"github.com/tasercake/pi-connect/core"
	"github.com/tasercake/pi-connect/platform/feishu"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestOriginalConnectStartsBernardAdapter(t *testing.T) {
	var sessionID string
	for index, route := range []string{"feishu:synthetic-chat", "bridge:web-admin:bernard"} {
		agent, err := pi.New(map[string]any{"cmd": os.Getenv("TEST_PI_CONNECT_ADAPTER"), "work_dir": os.Getenv("BERNARD_RUN_ROOT"), "transport": "rpc"})
		if err != nil {
			t.Fatal(err)
		}
		agent.(core.SessionEnvInjector).SetSessionEnv([]string{"CC_PROJECT=bernard", "CC_SESSION_KEY=" + route})
		session, err := agent.StartSession(context.Background(), "")
		if err != nil {
			t.Fatal(err)
		}
		defer session.Close()
		text := []string{"synthetic-input-im", "synthetic-input-web"}[index]
		if err := session.Send(text, nil, nil); err != nil {
			t.Fatal(err)
		}
		timer := time.NewTimer(20 * time.Second)
		done := false
		for !done {
			select {
			case event := <-session.Events():
				if event.Type == core.EventError {
					t.Fatalf("original Connect error: %v", event.Error)
				}
				if event.Type == core.EventResult {
					if strings.TrimSpace(event.Content) != "NO_REPLY" {
						t.Fatalf("expected silent receipt, got %q", event.Content)
					}
					done = true
				}
			case <-timer.C:
				t.Fatal("original Connect did not receive a terminal result")
			}
		}
		timer.Stop()
		id := session.CurrentSessionID()
		if id == "" {
			t.Fatal("missing broker main session id")
		}
		if index == 0 {
			sessionID = id
		} else if id == sessionID {
			t.Fatal("different trusted routes reused one native main history")
		}
		session.Close()
	}
	t.Log("unmodified pcon starts the adapter, receives silent receipts, and keeps each trusted route in its own native history")
}

func TestOriginalFeishuGeneratedConfigMatchesBrokerRoute(t *testing.T) {
	cfg, err := config.Load(filepath.Join(os.Getenv("BERNARD_RUN_ROOT"), ".bernard/config/connect.toml"))
	if err != nil {
		t.Fatal(err)
	}
	options := cfg.Projects[0].Platforms[0].Options
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "/auth/") {
			io.WriteString(w, `{"code":0,"tenant_access_token":"synthetic","expire":3600}`)
		} else {
			io.WriteString(w, `{"code":0,"data":{"user":{"name":"Synthetic"}}}`)
		}
	}))
	defer api.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	options["domain"], options["encrypt_key"], options["port"] = api.URL, "synthetic-key", strconv.Itoa(port)
	options["reaction_emoji"] = "none"
	platform, err := feishu.New(options)
	if err != nil {
		t.Fatal(err)
	}
	incoming := make(chan *core.Message, 1)
	pairedFile := filepath.Join(t.TempDir(), "paired.json")
	t.Setenv("BERNARD_PAIR_CODE", "synthetic route input")
	t.Setenv("BERNARD_PAIR_PLATFORM", "feishu")
	t.Setenv("BERNARD_PAIR_RESULT", pairedFile)
	synchronous := false
	quote := func(text string) string { return "'" + strings.ReplaceAll(text, "'", "'\"'\"'") + "'" }
	hooks := core.NewHookManager("bernard", []core.HookConfig{{Event: "message.received", Type: "command", Async: &synchronous,
		Command: "python3 " + quote(os.Getenv("TEST_IM_PAIR_HELPER")) + " hook"}})
	if err := platform.Start(func(_ core.Platform, message *core.Message) {
		hooks.Emit(core.HookEvent{Event: core.HookEventMessageReceived, Platform: message.Platform, SessionKey: message.SessionKey, UserID: message.UserID, Content: message.Content})
		incoming <- message
	}); err != nil {
		t.Fatal(err)
	}
	defer platform.Stop()
	body := fmt.Sprintf(`{"schema":"2.0","header":{"event_id":"synthetic-route-event","event_type":"im.message.receive_v1","create_time":"%d","app_id":"synthetic-app"},"event":{"sender":{"sender_id":{"open_id":"synthetic-owner"},"sender_type":"user"},"message":{"chat_id":"synthetic-chat","chat_type":"p2p","message_id":"synthetic-message","create_time":"%d","message_type":"text","content":"{\"text\":\"synthetic route input\"}"}}}`, time.Now().UnixMilli(), time.Now().UnixMilli())
	encrypted, err := larkcore.EncryptedEventMsg(context.Background(), body, "synthetic-key")
	if err != nil {
		t.Fatal(err)
	}
	envelope, err := json.Marshal(map[string]string{"encrypt": encrypted})
	if err != nil {
		t.Fatal(err)
	}
	endpoint := fmt.Sprintf("http://127.0.0.1:%d/feishu/webhook", port)
	deadline := time.Now().Add(5 * time.Second)
	for {
		request, err := http.NewRequest("POST", endpoint, bytes.NewReader(envelope))
		if err != nil {
			t.Fatal(err)
		}
		timestamp, nonce := strconv.FormatInt(time.Now().Unix(), 10), "synthetic-nonce"
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set(larkevent.EventRequestTimestamp, timestamp)
		request.Header.Set(larkevent.EventRequestNonce, nonce)
		request.Header.Set(larkevent.EventSignature, larkevent.Signature(timestamp, nonce, "synthetic-key", string(envelope)))
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			io.Copy(io.Discard, response.Body)
			response.Body.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	select {
	case message := <-incoming:
		if message.SessionKey != "feishu:synthetic-chat" {
			t.Fatalf("route %q does not match broker binding", message.SessionKey)
		}
		content, err := os.ReadFile(pairedFile)
		if err != nil {
			t.Fatal("original hook did not execute pairing helper", err)
		}
		var paired map[string]string
		if err := json.Unmarshal(content, &paired); err != nil {
			t.Fatal(err)
		}
		if paired["owner"] != message.UserID || paired["route"] != message.SessionKey {
			t.Fatal("pairing lost trusted metadata")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("original Feishu plugin did not deliver synthetic webhook event")
	}
}
