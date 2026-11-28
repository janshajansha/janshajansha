const { withAppBuildGradle, withProjectBuildGradle, withGradleProperties } = require('expo/config-plugins');

// SDK 54's Android template selects proguard-android.txt, which disables
// optimizations. Use Android's optimized defaults while retaining library rules.
module.exports = function withAndroidReleaseOptimization(config) {
  config = withProjectBuildGradle(config, (config) => {
    // SDK 54's Gradle 8.14.3 wrapper meets AGP 8.13's minimum Gradle version.
    // AGP 8.12+ is required for the optimized resource shrinker.
    const agpClasspath = /classpath\(['"]com\.android\.tools\.build:gradle(?::[^'"]+)?['"]\)/;
    if (!agpClasspath.test(config.modResults.contents)) {
      throw new Error('Could not find the Android Gradle plugin dependency. Review the Android toolchain configuration.');
    }
    config.modResults.contents = config.modResults.contents.replace(
      agpClasspath,
      "classpath('com.android.tools.build:gradle:8.13.2')"
    );
    return config;
  });

  config = withGradleProperties(config, (config) => {
    const key = 'android.r8.optimizedResourceShrinking';
    config.modResults = config.modResults.filter((entry) => entry.type !== 'property' || entry.key !== key);
    config.modResults.push({ type: 'property', key, value: 'true' });
    return config;
  });

  return withAppBuildGradle(config, (config) => {
    const contents = config.modResults.contents.replace(
      /proguard-android\.txt/g,
      'proguard-android-optimize.txt'
    );
    if (!contents.includes('proguard-android-optimize.txt')) {
      throw new Error('Could not find the Android default ProGuard configuration. Review the release build settings.');
    }
    config.modResults.contents = contents;
    return config;
  });
};
