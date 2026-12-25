import { storage, clearSession } from './session';
import { configureStore, createSlice } from '@reduxjs/toolkit';
const authSlice = createSlice({
  name: 'auth',
  initialState: { user: JSON.parse(storage().getItem('ll-user') || 'null') },
  reducers: {
    setUser(s, a) {
      s.user = a.payload;
      storage().setItem('ll-user', JSON.stringify(a.payload));
    },
    logout(s) {
      s.user = null;
      clearSession();
    },
  },
});
export const { setUser, logout } = authSlice.actions;
export const store = configureStore({ reducer: { auth: authSlice.reducer } });
