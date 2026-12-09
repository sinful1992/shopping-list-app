package com.familyshoppinglist.app;

import android.os.Build;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.facebook.react.ReactActivity;
import com.facebook.react.ReactActivityDelegate;
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint;
import com.facebook.react.defaults.DefaultReactActivityDelegate;
import com.zoontek.rnbootsplash.RNBootSplash;

public class MainActivity extends ReactActivity {

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    EdgeToEdge.enable(this);
    // bootsplash 7.4.1 sets itself up once per process and ignores later calls
    // until the React host activity is destroyed, so a second MainActivity
    // (recreate before JS loaded, NEW_TASK|CLEAR_TASK launch...) gets no theme
    // switch and no system-splash remover. Do both here on every create; on a
    // first launch init has already done exactly the same.
    RNBootSplash.init(this, R.style.BootTheme);
    setTheme(R.style.AppTheme);
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      getSplashScreen().setOnExitAnimationListener(view -> view.remove());
    }
    // Pass null: react-native-screens fragments cannot be restored from saved
    // state (IllegalStateException on relaunch after process death); RN rebuilds
    // the UI from scratch instead.
    super.onCreate(null);
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  @Override
  protected String getMainComponentName() {
    return "FamilyShoppingList";
  }

  /**
   * Returns the instance of the {@link ReactActivityDelegate}. Here we use a util class {@link
   * DefaultReactActivityDelegate} which allows you to easily enable Fabric and Concurrent React
   * (aka React 18) with two boolean flags.
   */
  @Override
  protected ReactActivityDelegate createReactActivityDelegate() {
    return new DefaultReactActivityDelegate(
        this,
        getMainComponentName(),
        // If you opted-in for the New Architecture, we enable the Fabric Renderer.
        DefaultNewArchitectureEntryPoint.getFabricEnabled());
  }
}
