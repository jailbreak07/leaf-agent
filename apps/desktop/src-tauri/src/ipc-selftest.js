(function () {
  if (window.__LEAF_IPC_SELFTEST_STARTED__) return;
  window.__LEAF_IPC_SELFTEST_STARTED__ = true;
  (async function () {
    var commands = [
      "leaf_desktop_get_node_status",
      "leaf_desktop_get_capability_config",
      "leaf_desktop_get_local_runtime_status"
    ];
    function formatErr(err) {
      if (typeof err === "string") return err;
      if (err && typeof err.message === "string" && err.message.length > 0) {
        return err.code ? (String(err.code) + ": " + err.message) : err.message;
      }
      if (err && typeof err === "object") {
        try {
          var serialized = JSON.stringify(err);
          if (serialized && serialized !== "{}") return serialized;
        } catch (_) {}
      }
      return String(err);
    }
    var aclPattern = /not allowed|permission|acl|forbidden/i;
    var internals = window.__TAURI_INTERNALS__;
    var invoke = internals && typeof internals.invoke === "function"
      ? function (cmd, args) {
          return args === undefined ? internals.invoke(cmd) : internals.invoke(cmd, args);
        }
      : (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === "function"
          ? function (cmd, args) {
              return args === undefined
                ? window.__TAURI__.core.invoke(cmd)
                : window.__TAURI__.core.invoke(cmd, args);
            }
          : null);
    var results = [];
    var passed = 0;
    var aclDeniedCount = 0;
    for (var i = 0; i < commands.length; i++) {
      var cmd = commands[i];
      if (!invoke) {
        results.push({ command: cmd, ok: false, aclDenied: false, error: "TAURI_INTERNALS_INVOKE_UNAVAILABLE" });
        continue;
      }
      try {
        await invoke(cmd);
        passed += 1;
        results.push({ command: cmd, ok: true, aclDenied: false });
      } catch (err) {
        var msg = formatErr(err);
        var aclDenied = aclPattern.test(msg);
        if (aclDenied) aclDeniedCount += 1;
        results.push({ command: cmd, ok: false, aclDenied: aclDenied, error: msg });
      }
    }
    var report = {
      ok: Boolean(invoke) && passed === commands.length,
      aclOk: Boolean(invoke) && aclDeniedCount === 0,
      passed: passed,
      aclDeniedCount: aclDeniedCount,
      total: commands.length,
      origin: String((window.location && window.location.origin) || ""),
      href: String((window.location && window.location.href) || ""),
      results: results
    };
    try {
      if (window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.emit === "function") {
        await window.__TAURI__.event.emit("leaf-desktop://ipc-selftest-result", report);
      } else if (invoke) {
        await invoke("plugin:event|emit", {
          event: "leaf-desktop://ipc-selftest-result",
          payload: report
        });
      }
    } catch (emitErr) {
      try {
        document.title = "LEAF_IPC_SELFTEST_EMIT_ERR:" + formatErr(emitErr);
      } catch (_) {}
    }
  })();
})();
