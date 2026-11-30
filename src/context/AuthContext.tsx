import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { User, CandidateProfile } from '../types';
import { api, setAuthToken, getAuthToken } from '../services/api';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
} from 'firebase/auth';
import { doc, setDoc, getDoc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../config/firebase';

interface AuthContextType {
  user: User | null;
  candidate: CandidateProfile | null;
  loading: boolean;
  login: (credentials: any) => Promise<any>;
  register: (data: any) => Promise<any>;
  googleLogin: (data?: any) => Promise<any>;
  logout: () => void;
  refreshUser: () => Promise<void>;
  updateCandidateState: (data: Partial<CandidateProfile>) => void;
}

const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
};

export const clearCandidateStorage = () => {
  try {
    const keysToRemove = [
      'aicqb_enrolled_cert_ids',
      'aicqb_completed_cert_ids',
      'aicqb_my_certs',
      'aicqb_my_schedules',
      'aicqb_my_enrollments',
      'aicqb_my_upcoming',
      'aicqb_my_completed',
      'aicqb_my_exams',
      'aicqb_my_all_exams',
      'aicqb_all_certifications',
    ];
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch (_) { }
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => {
    try {
      const token = localStorage.getItem('aicqb_token');
      if (!token) return null;
      const cached = localStorage.getItem('aicqb_user');
      return cached ? JSON.parse(cached) : null;
    } catch (_) {
      return null;
    }
  });
  const [candidate, setCandidate] = useState<CandidateProfile | null>(() => {
    try {
      const token = localStorage.getItem('aicqb_token');
      if (!token) return null;
      const cached = localStorage.getItem('aicqb_candidate');
      return cached ? JSON.parse(cached) : null;
    } catch (_) {
      return null;
    }
  });
  const [loading, setLoading] = useState<boolean>(() => {
    // Only true if token exists but no cached user profile in storage
    return !!localStorage.getItem('aicqb_token') && !localStorage.getItem('aicqb_user');
  });

  const isRefreshingRef = useRef(false);

  const refreshUser = async (silent = true) => {
    if (isRefreshingRef.current) return;
    isRefreshingRef.current = true;

    const token = getAuthToken();
    if (!token) {
      setUser(null);
      setCandidate(null);
      setLoading(false);
      isRefreshingRef.current = false;
      return;
    }

    if (!silent && !user) {
      setLoading(true);
    }

    try {
      const data = await withTimeout(api.getMe(), 2500, null as any);
      if (data && data.success && data.user) {
        setUser(data.user);
        setCandidate(data.candidate || null);
        localStorage.setItem('aicqb_user', JSON.stringify(data.user));
        if (data.candidate) localStorage.setItem('aicqb_candidate', JSON.stringify(data.candidate));
        setLoading(false);
        return;
      }
    } catch (err: any) {
      // If server explicitly returned 401 Unauthorized, clear credentials
      if (err?.message?.includes('401') || err?.message?.includes('Unauthorized') || err?.message?.includes('Session expired')) {
        setAuthToken(null);
        localStorage.removeItem('aicqb_user');
        localStorage.removeItem('aicqb_candidate');
        setUser(null);
        setCandidate(null);
      } else {
        // Network timeout / offline: retain cached user to guarantee zero-flicker experience
        const cachedUser = localStorage.getItem('aicqb_user');
        const cachedCand = localStorage.getItem('aicqb_candidate');
        if (cachedUser) {
          try {
            setUser(JSON.parse(cachedUser));
            if (cachedCand) setCandidate(JSON.parse(cachedCand));
          } catch (_) { }
        }
      }
    } finally {
      setLoading(false);
      isRefreshingRef.current = false;
    }
  };

  useEffect(() => {
    let isMounted = true;

    // Fast session restoration via Firebase authStateReady if available
    if (typeof (auth as any).authStateReady === 'function') {
      (auth as any).authStateReady().then(() => {
        if (!isMounted) return;
        const currentFbUser = auth.currentUser;
        if (currentFbUser) {
          currentFbUser.getIdToken().then((tok) => {
            if (tok && isMounted) setAuthToken(tok);
          }).catch(() => { });
        }
      }).catch(() => { });
    }

    // Subscribe to Firebase auth persistence across browser refreshes
    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (!isMounted) return;
      if (fbUser) {
        try {
          const tok = await fbUser.getIdToken();
          if (tok) setAuthToken(tok);
        } catch (_) { }
        // Refresh silently in background
        refreshUser(true);
      } else {
        const localToken = getAuthToken();
        if (!localToken) {
          setUser(null);
          setCandidate(null);
          setLoading(false);
        }
      }
    });

    // Run immediate silent validation in background
    refreshUser(true);

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  const loginWithFirebase = async (credentials: any, originalErr?: any) => {
    try {
      const email = credentials.email?.trim().toLowerCase();
      const userCredential = await signInWithEmailAndPassword(auth, email, credentials.password);
      const isAdmin = email.includes('admin');

      let userData: User | null = null;
      let candData: CandidateProfile | null = null;
      try {
        const [uDoc, cDoc] = await Promise.all([
          withTimeout(getDoc(doc(db, 'users', userCredential.user.uid)), 800, null as any),
          withTimeout(getDoc(doc(db, 'candidates', userCredential.user.uid)), 800, null as any),
        ]);
        if (uDoc && uDoc.exists && uDoc.exists()) userData = uDoc.data() as User;
        if (cDoc && cDoc.exists && cDoc.exists()) candData = cDoc.data() as CandidateProfile;
      } catch (_) { }

      if (!userData) {
        const cached = localStorage.getItem('aicqb_user');
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed.email === email) userData = parsed;
        }
      }

      const finalUser: User = userData || {
        id: userCredential.user.uid,
        uid: userCredential.user.uid,
        email,
        fullName: userCredential.user.displayName || email.split('@')[0],
        role: isAdmin ? 'Super Admin' : 'Candidate',
        candidateId: 'AICQB-1004721',
        status: 'Active',
        emailVerified: userCredential.user.emailVerified,
      };

      const finalCand: CandidateProfile = candData || {
        id: userCredential.user.uid,
        uid: userCredential.user.uid,
        candidateId: finalUser.candidateId || 'AICQB-1004721',
        fullName: finalUser.fullName,
        email,
        phoneNumber: '',
        country: 'India',
        address: '',
        gender: '',
        dateOfBirth: '',
        aboutMe: '',
        profileCompletion: 80,
        emailVerified: userCredential.user.emailVerified,
        rewardPoints: 100,
        activeCertificationsCount: 0,
        upcomingExamsCount: 0,
        certificatesEarnedCount: 0,
        coursesInProgressCount: 0,
      };

      const token = await userCredential.user.getIdToken();
      setAuthToken(token);
      setUser(finalUser);
      setCandidate(finalCand);
      localStorage.setItem('aicqb_user', JSON.stringify(finalUser));
      localStorage.setItem('aicqb_candidate', JSON.stringify(finalCand));

      clearCandidateStorage();
      return { success: true, token, user: finalUser, candidate: finalCand };
    } catch (fbErr: any) {
      if (fbErr.code === 'auth/user-not-found' || fbErr.code === 'auth/wrong-password' || fbErr.code === 'auth/invalid-credential') {
        throw new Error('Invalid email or password. Please check your credentials.');
      }
      throw originalErr || fbErr;
    }
  };

  const login = async (credentials: any) => {
    try {
      const data = await api.login(credentials);
      if (data.success && data.token) {
        setAuthToken(data.token);
        setUser(data.user);
        setCandidate(data.candidate);
        localStorage.setItem('aicqb_user', JSON.stringify(data.user));
        if (data.candidate) localStorage.setItem('aicqb_candidate', JSON.stringify(data.candidate));
        clearCandidateStorage();
        return data;
      }
      return data;
    } catch (apiErr: any) {
      console.warn('API login returned error, attempting Firebase Auth fallback:', apiErr);
      return await loginWithFirebase(credentials, apiErr);
    }
  };

  const registerWithFirebase = async (formData: any) => {
    const email = formData.email?.trim().toLowerCase();
    const password = formData.password;
    if (!email || !password) {
      throw new Error('Please provide email and password.');
    }

    // Step 1: Execute createUserWithEmailAndPassword in Firebase Authentication (Project: aiicqb)
    let userCredential;
    try {
      userCredential = await createUserWithEmailAndPassword(auth, email, password);
    } catch (fbErr: any) {
      console.error('[Firebase Auth] createUserWithEmailAndPassword error:', fbErr.code, fbErr.message);
      let humanMsg = fbErr.message || 'Registration failed.';
      if (fbErr.code === 'auth/email-already-in-use') {
        humanMsg = 'An account with this email address already exists. Please log in.';
      } else if (fbErr.code === 'auth/weak-password') {
        humanMsg = 'Password should be at least 6 characters.';
      } else if (fbErr.code === 'auth/invalid-email') {
        humanMsg = 'Please enter a valid email address.';
      } else if (fbErr.code === 'auth/operation-not-allowed') {
        humanMsg = 'Email/Password registration is not enabled in Firebase Authentication.';
      } else if (fbErr.code === 'auth/network-request-failed') {
        humanMsg = 'Network error connecting to Firebase servers. Please verify your connection.';
      }
      const customErr = new Error(humanMsg);
      (customErr as any).code = fbErr.code;
      throw customErr;
    }

    const firebaseUser = userCredential.user;
    const firebaseUid = firebaseUser.uid;

    // Step 2: Set user display name in Firebase Auth
    if (formData.fullName) {
      await updateProfile(firebaseUser, { displayName: formData.fullName.trim() }).catch((upErr) => {
        console.warn('[Firebase Auth] updateProfile warning:', upErr?.message);
      });
    }

    // Step 3: Construct local and Firestore user records using the genuine Firebase UID
    const candidateId = `AICQB-${Math.floor(1004700 + Math.random() * 9000)}`;
    const formattedPhone = formData.phoneNumber ? `${formData.countryCode || '+91'} ${formData.phoneNumber.trim()}` : '';

    const newUser: User = {
      id: firebaseUid,
      uid: firebaseUid,
      email,
      fullName: formData.fullName?.trim() || email.split('@')[0],
      role: 'Candidate',
      candidateId,
      organization: formData.organization || formData.companyName || '',
      employeeId: formData.employeeId || '',
      phoneNumber: formattedPhone,
      status: 'Active',
      emailVerified: firebaseUser.emailVerified,
    };

    const newCand: CandidateProfile = {
      id: firebaseUid,
      uid: firebaseUid,
      candidateId,
      fullName: newUser.fullName,
      email,
      country: formData.country || 'India',
      phoneNumber: formattedPhone,
      address: '',
      gender: 'Not specified',
      dateOfBirth: '',
      aboutMe: '',
      profileCompletion: 80,
      emailVerified: firebaseUser.emailVerified,
      rewardPoints: 100,
      activeCertificationsCount: formData.selectedCertificationId ? 1 : 0,
      upcomingExamsCount: 0,
      certificatesEarnedCount: 0,
      coursesInProgressCount: 0,
      organization: newUser.organization,
      employeeId: newUser.employeeId,
    };

    // Step 4: Save user profile to Firestore collection 'users' and 'candidates'
    try {
      await withTimeout(
        Promise.all([
          setDoc(doc(db, 'users', firebaseUid), {
            ...newUser,
            createdAt: new Date().toISOString(),
          }),
          setDoc(doc(db, 'candidates', firebaseUid), {
            ...newCand,
            createdAt: new Date().toISOString(),
          }),
        ]),
        8000,
        null
      );
    } catch (firestoreErr: any) {
      console.warn('[Firestore] Profile write note:', firestoreErr?.message);
    }

    // Step 5: Sync with Backend API passing the exact Firebase UID
    const token = await firebaseUser.getIdToken();
    try {
      await api.register({
        ...formData,
        uid: firebaseUid,
        id: firebaseUid,
        candidateId,
        firebaseUid,
      });
    } catch (apiErr: any) {
      console.warn('[API Sync] Backend registration sync warning:', apiErr?.message);
    }

    // Step 6: Set user session
    setAuthToken(token);
    setUser(newUser);
    setCandidate(newCand);
    localStorage.setItem('aicqb_user', JSON.stringify(newUser));
    localStorage.setItem('aicqb_candidate', JSON.stringify(newCand));

    clearCandidateStorage();
    return { success: true, token, user: newUser, candidate: newCand, firebaseUid };
  };

  const register = async (formData: any) => {
    // Primary flow: execute directly via Firebase Authentication
    return await registerWithFirebase(formData);
  };

  const googleLogin = async (googleData?: any) => {
    try {
      let dataPayload = googleData;
      let fbUser: any = null;
      let idToken: string = '';

      if (!dataPayload || !dataPayload.email) {
        // Step 1: Open Google's official account selection and authentication popup
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        const result = await signInWithPopup(auth, provider);
        fbUser = result.user;
        idToken = await fbUser.getIdToken();
        dataPayload = {
          email: fbUser.email?.toLowerCase().trim() || '',
          fullName: fbUser.displayName || fbUser.email?.split('@')[0] || '',
          photoUrl: fbUser.photoURL || '',
          idToken,
          firebaseUid: fbUser.uid,
          emailVerified: fbUser.emailVerified ?? true,
        };
      }

      const firebaseUid = dataPayload.firebaseUid || (auth.currentUser ? auth.currentUser.uid : '');
      const cleanEmail = (dataPayload.email || '').toLowerCase().trim();
      const fullName = dataPayload.fullName || cleanEmail.split('@')[0];
      const photoUrl = dataPayload.photoUrl || '';
      const emailVerified = dataPayload.emailVerified ?? true;

      if (!cleanEmail) {
        throw new Error('Google sign-in did not return a valid email address.');
      }

      // Step 2: Check whether the user already exists in Firestore
      let userProfile: User | null = null;
      let candidateProfile: CandidateProfile | null = null;

      if (firebaseUid) {
        try {
          const userDocRef = doc(db, 'users', firebaseUid);
          const userSnap = await withTimeout(getDoc(userDocRef), 4500, null as any);

          if (userSnap && userSnap.exists()) {
            // Existing user: update last login timestamp without altering role or candidate ID
            const existingData = userSnap.data();
            const updatedFields = {
              lastLoginAt: new Date().toISOString(),
              loginMethod: 'google',
              photoUrl: photoUrl || existingData.photoUrl || '',
            };
            await withTimeout(updateDoc(userDocRef, updatedFields), 3000, null).catch(() => {});
            userProfile = {
              ...(existingData as any),
              ...updatedFields,
              id: firebaseUid,
              uid: firebaseUid,
            };
          } else {
            // New user: create record in Firestore 'users' collection with default Candidate role
            const candidateId = `AIICQB-${Math.floor(1004700 + Math.random() * 9000)}`;
            const newUser: User = {
              id: firebaseUid,
              uid: firebaseUid,
              email: cleanEmail,
              fullName,
              photoUrl,
              role: 'Candidate', // Default Candidate role strictly enforced
              candidateId,
              status: 'Active',
              emailVerified,
              loginMethod: 'google',
              createdAt: new Date().toISOString(),
              lastLoginAt: new Date().toISOString(),
            };

            const newCand: CandidateProfile = {
              id: firebaseUid,
              uid: firebaseUid,
              candidateId,
              fullName,
              email: cleanEmail,
              phoneNumber: '',
              country: 'India',
              address: '',
              gender: 'Not specified',
              dateOfBirth: '',
              aboutMe: '',
              photoUrl,
              profileCompletion: 60,
              emailVerified,
              rewardPoints: 100,
              activeCertificationsCount: 0,
              upcomingExamsCount: 0,
              certificatesEarnedCount: 0,
              coursesInProgressCount: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              lastLoginAt: new Date().toISOString(),
            };

            await withTimeout(
              Promise.all([
                setDoc(userDocRef, newUser),
                setDoc(doc(db, 'candidates', firebaseUid), newCand),
              ]),
              5000,
              null
            ).catch((err) => console.warn('[Firestore] Google user creation warning:', err?.message));

            userProfile = newUser;
            candidateProfile = newCand;
          }

          if (!candidateProfile) {
            const candSnap = await withTimeout(getDoc(doc(db, 'candidates', firebaseUid)), 3000, null as any).catch(() => null);
            if (candSnap && candSnap.exists()) {
              candidateProfile = candSnap.data() as CandidateProfile;
            }
          }
        } catch (fsErr: any) {
          console.warn('[Firestore] Google auth synchronization note:', fsErr?.message);
        }
      }

      // Step 3: Synchronize with backend API authentication
      let backendData: any = null;
      try {
        backendData = await withTimeout(api.googleLogin(dataPayload), 4000, null as any);
      } catch (beErr: any) {
        console.warn('[API Sync] Backend google login notice:', beErr?.message);
      }

      const finalToken = backendData?.token || idToken || (auth.currentUser ? await auth.currentUser.getIdToken().catch(() => '') : '');
      const finalUser: User = backendData?.user || userProfile || {
        id: firebaseUid,
        uid: firebaseUid,
        email: cleanEmail,
        fullName,
        photoUrl,
        role: 'Candidate',
        candidateId: candidateProfile?.candidateId || `AIICQB-${Math.floor(1004700 + Math.random() * 9000)}`,
        status: 'Active',
        emailVerified,
        loginMethod: 'google',
      };
      const finalCand: CandidateProfile = backendData?.candidate || candidateProfile || {
        id: firebaseUid,
        uid: firebaseUid,
        candidateId: finalUser.candidateId || `AIICQB-${Math.floor(1004700 + Math.random() * 9000)}`,
        fullName: finalUser.fullName,
        email: cleanEmail,
        photoUrl,
        phoneNumber: '',
        country: 'India',
        address: '',
        gender: 'Not specified',
        dateOfBirth: '',
        aboutMe: '',
        profileCompletion: 60,
        emailVerified,
        rewardPoints: 100,
        activeCertificationsCount: 0,
        upcomingExamsCount: 0,
        certificatesEarnedCount: 0,
        coursesInProgressCount: 0,
      };

      if (finalToken) {
        setAuthToken(finalToken);
      }
      setUser(finalUser);
      setCandidate(finalCand);
      localStorage.setItem('aicqb_user', JSON.stringify(finalUser));
      localStorage.setItem('aicqb_candidate', JSON.stringify(finalCand));
      clearCandidateStorage();

      return {
        success: true,
        token: finalToken,
        user: finalUser,
        candidate: finalCand,
      };
    } catch (apiErr: any) {
      console.warn('Google sign-in error:', apiErr);
      if (apiErr?.code === 'auth/popup-closed-by-user' || apiErr?.code === 'auth/cancelled-popup-request') {
        return { success: false, message: 'Google sign-in was cancelled.' };
      }
      if (apiErr?.code === 'auth/popup-blocked') {
        return { success: false, message: 'Google sign-in popup was blocked by browser. Please allow popups.' };
      }
      if (apiErr?.code === 'auth/network-request-failed') {
        return { success: false, message: 'Network connection error. Please check your internet connection.' };
      }
      if (apiErr?.code === 'auth/unauthorized-domain') {
        return { success: false, message: 'This domain is not authorized in Firebase Console for Google authentication.' };
      }
      return {
        success: false,
        message: apiErr?.message || 'Google authentication failed. Please try again.',
      };
    }
  };

  const logout = () => {
    setAuthToken(null);
    setUser(null);
    setCandidate(null);
    localStorage.removeItem('aicqb_user');
    localStorage.removeItem('aicqb_candidate');
    clearCandidateStorage();
    auth.signOut().catch(() => { });
  };

  const updateCandidateState = (data: Partial<CandidateProfile>) => {
    if (candidate) {
      const updated = { ...candidate, ...data };
      setCandidate(updated);
      localStorage.setItem('aicqb_candidate', JSON.stringify(updated));
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        candidate,
        loading,
        login,
        register,
        googleLogin,
        logout,
        refreshUser,
        updateCandidateState,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

