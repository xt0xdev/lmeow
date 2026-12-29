package `fun`.lmeow.wallet

import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject

class ApproveActivity : AppCompatActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val id = intent.getStringExtra("id") ?: ""
    val payload = JSONObject(intent.getStringExtra("payload") ?: "{}")
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(40, 40, 40, 40)
    }
    root.addView(TextView(this).apply { text = payload.optString("title", "Confirm"); textSize = 22f })
    root.addView(TextView(this).apply { text = payload.optString("origin") })
    val rows = payload.optJSONArray("rows") ?: JSONArray()
    for (i in 0 until rows.length()) {
      val row = rows.getJSONArray(i)
      root.addView(TextView(this).apply { text = row.optString(0) + ": " + row.optString(1) })
    }
    val password = EditText(this).apply {
      hint = "Password"
      inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
      visibility = if (payload.optString("kind") == "unlock") android.view.View.VISIBLE else android.view.View.GONE
    }
    root.addView(password)
    val buttons = LinearLayout(this)
    val reject = Button(this).apply { text = "Reject" }
    val approve = Button(this).apply { text = "Approve" }
    buttons.addView(reject)
    buttons.addView(approve)
    root.addView(buttons)
    setContentView(root)

    fun finishWith(ok: Boolean) {
      val view = WalletBridge.engineView
      val pass = JSONObject.quote(password.text.toString())
      view?.post {
        view.evaluateJavascript("window.lmeowAndroidApproveResult(${JSONObject.quote(id)}, $ok, $pass)", null)
      }
      finish()
    }
    reject.setOnClickListener { finishWith(false) }
    approve.setOnClickListener { finishWith(true) }
  }
}
