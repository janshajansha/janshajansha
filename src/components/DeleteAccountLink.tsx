import React, { useRef, useState } from 'react';
import { Alert, StyleSheet } from 'react-native';
import { Button } from './common';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { authApi } from '../api/auth';
import { useAuthStore } from '../store/authStore';
import { COLORS, SPACING } from '../theme';

export default function DeleteAccountLink() {
  const queryClient = useQueryClient();
  const clearAuth = useAuthStore(state => state.clearAuth);
  const roles = useAuthStore(state => state.user?.roles);
  const inFlight = useRef(false);
  const [deleting, setDeleting] = useState(false);

  const deleteAccount = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    try {
      const result = await authApi.deleteAccount();
      await queryClient.cancelQueries();
      queryClient.clear();
      await clearAuth();
      Alert.alert('Account deleted', result.message || 'Your account has been permanently deleted.');
    } catch (error) {
      Alert.alert(
        'Unable to delete account',
        error instanceof Error ? error.message : 'Please try again.',
      );
    } finally {
      inFlight.current = false;
      setDeleting(false);
    }
  };

  // Administrators share the technician screen but cannot self-delete.
  if (roles?.includes('administrator')) return null;

  const handlePress = () => {
    Alert.alert(
      'Delete account?',
      'Are you sure you want to permanently delete your account? This action cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete account',
          style: 'destructive',
          onPress: deleteAccount,
        },
      ],
    );
  };

  return (
    <Button
      title="Delete account"
      variant="secondary"
      icon={<Ionicons name="trash-outline" size={18} color={COLORS.error} />}
      textStyle={styles.label}
      loading={deleting}
      disabled={deleting}
      onPress={handlePress}
      style={styles.button}
    />
  );
}

const styles = StyleSheet.create({
  button: {
    marginTop: SPACING.sm,
    backgroundColor: 'rgba(239, 68, 68, 0.08)',
    borderWidth: 1.5,
    borderColor: COLORS.error,
  },
  label: {
    color: COLORS.error,
  },
});
