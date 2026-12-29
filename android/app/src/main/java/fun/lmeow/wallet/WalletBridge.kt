package `fun`.lmeow.wallet

import android.content.Intent
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity

class WalletBridge(private val activity: AppCompatActivity, private val web: WebView) {
  @JavascriptInterface
  fun approve(id: String, payload: String) {
    val intent = Intent(activity, ApproveActivity::class.java)
    intent.putExtra("id", id)
    intent.putExtra("payload", payload)
    activity.startActivity(intent)
  }

  @JavascriptInterface
  fun engineResult(id: String, payload: String) {
    DappBridge.finish(id, payload)
  }

  companion object {
    var engineView: WebView? = null
  }

  init {
    engineView = web
  }
}
