export const storage = () =>
    sessionStorage.getItem('ll-tab') === 'yes' ? sessionStorage : localStorage;
  export function clearSession() {
    const target = storage();
    for (const name of ['ll-user', 'll-token', 'll-campus', 'll-focus']) target.removeItem(name);
    sessionStorage.removeItem('ll-focus');
  }
  export function startSession(data, remember) {
    clearSession();
    if (remember) sessionStorage.removeItem('ll-tab');
    else sessionStorage.setItem('ll-tab', 'yes');
    const target = storage();
    if (data.token) target.setItem('ll-token', data.token);
    if (data.user) target.setItem('ll-user', JSON.stringify(data.user));
    if (data.campusToken) target.setItem('ll-campus', data.campusToken);
  }
  