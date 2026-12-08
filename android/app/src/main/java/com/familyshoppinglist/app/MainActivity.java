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

  // MainActivity instances created and not yet destroyed in this process.
  // RNBootSplash.init only works once per process (until the host activity is
  // destroyed), so a second live instance must not rely on it.
  private static int sLiveInstances = 0;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    EdgeToEdge.enable(this);
    if (sLiveInstances == 0) {
      RNBootSplash.init(this, R.style.BootTheme);
    } else {
      // Another MainActivity already owns the splash (task restore + launch,
      // notification tap...). init would be ignored and this activity would
      // keep BootTheme with the system splash on top forever. The JS app is
      // already loaded, so switch straight to the app theme and drop the
      // system splash view without animation.
      setTheme(R.style.AppTheme);
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        getSplashScreen().setOnExitAnimationListener(view -> view.remove());
      }
    }
    sLiveInstances++;
    // Pass null: react-native-screens fragments cannot be restored from saved
    // state (IllegalStateException on relaunch after process death); RN rebuilds
    // the UI from scratch instead.
    super.onCreate(null);
  }

  @Override
  protected void onDestroy() {
    sLiveInstances = Math.max(0, sLiveInstances - 1);
    super.onDestroy();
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
