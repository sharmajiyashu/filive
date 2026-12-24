export function validateStrongAdminPassword(password: string): string | null {
  const pwd = String(password || '');
  if (pwd.length < 8) {
    return 'Password must be at least 8 characters long';
  }
  if (!/[A-Z]/.test(pwd)) {
    return 'Password must include at least one uppercase letter';
  }
  if (!/[a-z]/.test(pwd)) {
    return 'Password must include at least one lowercase letter';
  }
  if (!/\d/.test(pwd)) {
    return 'Password must include at least one number';
  }
  if (!/[^A-Za-z0-9]/.test(pwd)) {
    return 'Password must include at least one special character';
  }
  return null;
}
