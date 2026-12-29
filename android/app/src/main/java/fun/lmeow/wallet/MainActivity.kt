package `fun`.lmeow.wallet

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader

class MainActivity : AppCompatActivity() {
  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    val openDapp = Button(this).apply {
      text = "Open dApp browser"
      setOnClickListener { startActivity(Intent(this@MainActivity, DappActivity::class.java)) }
    }
    val web = WebView(this)
    root.addView(openDapp)
    root.addView(web, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
    setContentView(root)

    val loader = WebViewAssetLoader.Builder()
      .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
      .build()
    web.settings.javaScriptEnabled = true
    web.settings.domStorageEnabled = true
    web.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        return loader.shouldInterceptRequest(request.url)
      }
    }
    web.addJavascriptInterface(WalletBridge(this, web), "LmeowAndroid")
    web.loadUrl("https://appassets.androidplatform.net/assets/www/popup.html")
  }

  override fun onResume() {
    super.onResume()
    val web = (findViewById<android.view.ViewGroup>(android.R.id.content).getChildAt(0) as LinearLayout).getChildAt(1) as WebView
    WalletBridge.engineView = web
  }
}
