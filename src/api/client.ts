import axios, {
  AxiosInstance,
  AxiosError,
  InternalAxiosRequestConfig,
  AxiosResponse,
} from 'axios';
import { useAuthStore } from '../store/authStore';
import { API_BASE_URL, API_TIMEOUT } from '../constants/api';

// ──────────────────────────────────────────
// Axios instance
// ──────────────────────────────────────────
const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: API_TIMEOUT,
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  },
});

// ──────────────────────────────────────────
// Request interceptor — attach Bearer token
// ──────────────────────────────────────────
apiClient.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    // Session hydration owns disk reads. Use memory so temporary native storage
    // failures cannot turn authenticated requests into anonymous requests.
    const token = useAuthStore.getState().token;
    if (token && !config.headers.has('Authorization')) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// ──────────────────────────────────────────
// Response interceptor — normalize errors ONLY
//
// IMPORTANT: We do NOT call clearAuth() here.
// Background polling queries run every 15–30 s; a single transient 401
// (WordPress cookie conflict, brief DB hiccup) would log the user out.
//
// Session validation preserves credentials; logout and successful account deletion
// explicitly clear them. API errors are displayed by their calling screens.
// ──────────────────────────────────────────
apiClient.interceptors.response.use(
  (response: AxiosResponse) => response,
  (error: AxiosError<{ success: false; code: string; message: string }>) => {
    if (!error.response) {
      return Promise.reject(new Error('Network error. Please check your connection.'));
    }

    const { status, data } = error.response;

    const message =
      data?.message ||
      (status === 401
        ? 'Session expired. Please log in again.'
        : status === 404
        ? 'Not found.'
        : status >= 500
        ? 'Server error. Please try again later.'
        : 'Request failed.');

    const err = new Error(message) as Error & { status: number };
    err.status = status;
    return Promise.reject(err);
  }
);

export default apiClient;