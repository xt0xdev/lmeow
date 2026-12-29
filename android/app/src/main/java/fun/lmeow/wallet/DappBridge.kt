package `fun`.lmeow.wallet

import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

class DappBridge(private val engine: WebView, private val dapp: WebView) {
  @JavascriptInterface
  fun request(id: String, raw: String) {
    pending[id] = dapp
    engine.post {
      engine.evaluateJavascript(
        "window.lmeowAndroidHandle(${JSONObject.quote(raw)}, ${JSONObject.quote(id)})",
        null,
      )
    }
  }

  companion object {
    val pending = mutableMapOf<String, WebView>()

    fun finish(id: String, payload: String) {
      val view = pending.remove(id) ?: return
      view.post {
        view.evaluateJavascript(
          "window.__lmeowResolve(${JSONObject.quote(id)}, ${JSONObject.quote(payload)})",
          null,
        )
      }
    }
  }
}
