import { generateSecret, generateURI, verify } from 'otplib';
import { decrypt } from '@/lib/crypto';

export const generateTwoFactorSecret = (email: string) => {
  const secret = generateSecret();
  const serviceName = 'CrabS3';
  const uri = generateURI({
    secret,
    issuer: serviceName,
    label: email,
  });

  return { secret, uri };
}

/** `secret` is the value stored in users.twoFactorSecret, encrypted or not. */
export const verifyTwoFactorToken = async (token: string, secret: string) => {
  try {
    // ±30 s (one step either way), as most apps do, to absorb clock drift and typing time.
    const result = await verify({ token, secret: decrypt(secret), epochTolerance: 30 });
    return result.valid;
  } catch (error) {
    console.error('Error verifying 2FA token:', error);
    return false;
  }
}
