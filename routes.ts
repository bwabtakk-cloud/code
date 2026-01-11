import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { setupAuth } from "./replitAuth";
import { insertBusinessSchema, insertProductSchema, insertCategorySchema, users } from "@shared/schema";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { upload, uploadToCloudinary } from "./cloudinary";
import { db } from "./db";
import { eq, inArray } from "drizzle-orm";
import { ilike } from "drizzle-orm";
import passport from "passport";

// JWT-based authentication middleware
function isAuthenticated(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    console.log('❌ No Authorization header provided');
    return res.status(401).json({ message: "Unauthorized - No token provided" });
  }

  // Extract token from "Bearer <token>" format
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : authHeader;

  if (!token) {
    console.log('❌ No token in Authorization header');
    return res.status(401).json({ message: "Unauthorized - Invalid token format" });
  }

  // Verify token
  const { verifyToken } = require('./jwt');
  const payload = verifyToken(token);

  if (!payload) {
    console.log('❌ Invalid or expired token');
    return res.status(401).json({ message: "Unauthorized - Invalid or expired token" });
  }

  // Attach user info to request
  req.user = payload;
  req.userId = payload.userId;

  console.log('✅ Authenticated user:', payload.email, 'Role:', payload.role);
  next();
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Setup auth based on environment
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) {
    console.log('🔧 Setting up auth with sessions (non-Lambda environment)');
    await setupAuth(app);
  } else {
    console.log('☁️ Lambda environment detected - setting up auth without sessions');
    const { setupAuthForLambda } = require('./lambdaAuth');
    await setupAuthForLambda(app);
  }

  // Google OAuth routes
  app.get('/api/auth/google',
    (req, res, next) => {
      const state = req.query.state as string || 'jordan';
      console.log('🔐 [OAuth] Starting Google OAuth flow...');
      console.log('🌍 [OAuth] Country from state:', state);
      console.log('🔗 [OAuth] Callback URL:', process.env.GOOGLE_CALLBACK_URL);
      console.log('🔗 [OAuth] Frontend URL:', process.env.FRONTEND_URL);
      next();
    },
    passport.authenticate('google', {
      scope: ['profile', 'email'],
      prompt: 'select_account',
      state: 'passthrough' // Pass state parameter through to callback
    })
  );

  app.get('/api/auth/google/callback',
    (req, res, next) => {
      console.log('=== Google callback received ===');
      console.log('Query params:', req.query);
      console.log('Headers:', req.headers);
      next();
    },
    (req, res, next) => {
      passport.authenticate('google', {
        failureRedirect: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/auth?error=google_auth_failed` : '/auth?error=google_auth_failed',
        session: false
      }, (err: any, user: any, info: any) => {
        console.log('=== Passport authenticate callback ===');
        console.log('Error:', err);
        console.log('User:', user);
        console.log('Info:', info);

        if (err) {
          console.error('Authentication error:', err);
          const errorUrl = process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/auth?error=auth_error` : '/auth?error=auth_error';
          return res.redirect(errorUrl);
        }

        if (!user) {
          console.log('No user returned from authentication');
          const errorUrl = process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/auth?error=no_user` : '/auth?error=no_user';
          return res.redirect(errorUrl);
        }

        req.user = user;
        next();
      })(req, res, next);
    },
    async (req: any, res) => {
      try {
        console.log('=== Final callback handler ===');
        console.log('🔐 [OAuth] Google authentication successful');
        console.log('🔐 [OAuth] User ID:', req.user?.id);
        console.log('🔐 [OAuth] User email:', req.user?.email);
        console.log('🔐 [OAuth] User role:', req.user?.role);

        if (!req.user) {
          console.log('❌ [OAuth] No user object in request');
          const errorUrl = process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/auth?error=no_user` : '/auth?error=no_user';
          return res.redirect(errorUrl);
        }

        // Generate JWT token instead of cookie
        const { generateToken } = await import('./jwt');
        const token = generateToken({
          userId: req.user.id,
          email: req.user.email,
          role: req.user.role,
          country: req.user.country,
        });

        console.log('🎫 [OAuth] Generated JWT token for user:', req.user.email);

        // Redirect to frontend with token in URL
        const successUrl = process.env.FRONTEND_URL || '/';
        const redirectUrl = `${successUrl}/auth/callback?token=${token}`;
        console.log('✅ [OAuth] Redirecting to:', redirectUrl);
        res.redirect(redirectUrl);
      } catch (error) {
        console.error('❌ [OAuth] Callback error:', error);
        const errorUrl = process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/auth?error=callback_failed` : '/auth?error=callback_failed';
        res.redirect(errorUrl);
      }
    }
  );

  // Get current user info from JWT token
  app.get('/api/auth/user', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const user = await storage.getUser(userId);

      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Return user info without sensitive data
      res.json({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        country: user.country,
        profileImageUrl: user.profileImageUrl,
      });
    } catch (error) {
      console.error('Error fetching user:', error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // simple slugify helper (preserves unicode letters/numbers)
  function slugify(input: string) {
    return input
      .toString()
      .toLowerCase()
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}\-_]+/gu, '')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }


  // Image upload endpoint
  app.post('/api/upload', isAuthenticated, upload.single('image'), async (req: any, res) => {
    try {
      console.log('📤 [Upload] Image upload request received');

      if (!req.file) {
        console.log('❌ [Upload] No file in request');
        return res.status(400).json({
          success: false,
          message: "لم يتم رفع أي ملف"
        });
      }

      const folder = req.body.folder || 'digital-gateway';
      console.log(`📤 [Upload] Uploading to Cloudinary folder: ${folder}`);

      const imageUrl = await uploadToCloudinary(req.file.buffer, folder);

      console.log(`✅ [Upload] Image uploaded successfully: ${imageUrl}`);

      res.status(200).json({
        success: true,
        url: imageUrl,
        message: "تم رفع الصورة بنجاح"
      });
    } catch (error) {
      console.error("❌ [Upload] Upload error:", error);
      res.status(500).json({
        success: false,
        message: "فشل رفع الصورة",
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Auth endpoints
  app.post('/api/auth/login', async (req, res) => {
    try {
      console.log('🔐 [Login] Login attempt for:', req.body.email);
      const { email, password } = req.body;

      if (!email || !password) {
        console.log('❌ [Login] Missing email or password');
        return res.status(400).json({ message: "البريد الإلكتروني وكلمة المرور مطلوبان" });
      }

      // Get user by email
      const user = await storage.getUserByEmail(email);

      if (!user) {
        console.log('❌ [Login] User not found:', email);
        return res.status(401).json({ message: "البريد الإلكتروني أو كلمة المرور غير صحيحة" });
      }

      // Check if user has a password
      if (!user.password) {
        console.log('❌ [Login] User has no password (OAuth user):', email);
        return res.status(401).json({ message: "هذا الحساب لم يتم إعداده بكلمة مرور. يرجى استخدام تسجيل الدخول عبر Google" });
      }

      // Verify password using bcrypt
      const isPasswordValid = await bcrypt.compare(password, user.password);

      if (!isPasswordValid) {
        console.log('❌ [Login] Invalid password for:', email);
        return res.status(401).json({ message: "البريد الإلكتروني أو كلمة المرور غير صحيحة" });
      }

      console.log('✅ [Login] Password verified for:', email);

      // Generate JWT token instead of cookie
      const { generateToken } = await import('./jwt');
      const token = generateToken({
        userId: user.id,
        email: user.email || '',
        role: user.role || 'user',
        country: user.country || undefined,
      });

      console.log('🎫 [Login] Generated JWT token for user:', email);

      // Return token and user info
      res.json({
        success: true,
        token,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          country: user.country,
          profileImageUrl: user.profileImageUrl,
        },
      });
    } catch (error) {
      console.error('❌ [Login] Error:', error);
      res.status(500).json({ message: "حدث خطأ أثناء تسجيل الدخول" });
    }
  });

  app.post('/api/auth/signup', async (req, res) => {
    try {
      const { email, password, firstName, lastName, country } = req.body;

      if (!email || !password || !firstName || !lastName) {
        return res.status(400).json({ message: "جميع الحقول مطلوبة" });
      }

      // Validate password strength
      if (password.length < 6) {
        return res.status(400).json({ message: "كلمة المرور يجب أن تكون 6 أحرف على الأقل" });
      }

      // Check if user already exists
      const existingUser = await storage.getUserByEmail(email);
      if (existingUser) {
        return res.status(400).json({ message: "البريد الإلكتروني مستخدم بالفعل" });
      }

      // Hash password using bcrypt
      const saltRounds = 10;
      const hashedPassword = await bcrypt.hash(password, saltRounds);

      // Determine country from request or default to jordan
      const userCountry = (country as 'jordan') || 'jordan';
      console.log(`� [Signup] Creating new user with country: ${userCountry}`);

      // Create new user
      const userId = `user_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      await storage.upsertUser({
        id: userId,
        email,
        password: hashedPassword,
        firstName,
        lastName,
        role: 'subscriber', // default role for new users
        country: userCountry // Set country from request
      });

      // Get the created user
      const user = await storage.getUser(userId);

      if (!user) {
        return res.status(500).json({ message: "فشل إنشاء الحساب" });
      }

      console.log(`✅ [Signup] User created successfully:`, { id: user.id, email: user.email, country: user.country });

      // Set session
      (req as any).session.userId = user.id;
      (req as any).session.user = user;

      // Save session explicitly
      (req as any).session.save((err: any) => {
        if (err) {
          console.error('Session save error:', err);
          return res.status(500).json({ message: "حدث خطأ في حفظ الجلسة" });
        }

        res.json({
          success: true,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            country: user.country
          }
        });
      });
    } catch (error) {
      console.error("Signup error:", error);
      res.status(500).json({ message: "حدث خطأ أثناء إنشاء الحساب" });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    console.log('Logout endpoint called');
    console.log('Session exists:', !!req.session);

    // Clear all cookies (session, userId, etc.)
    const cookieOptions = {
      httpOnly: true,
      secure: true,
      sameSite: 'none' as const,
      // Don't set domain for cross-origin to work properly
    };

    res.clearCookie('connect.sid', cookieOptions);
    res.clearCookie('userId', cookieOptions);

    if (!req.session) {
      console.log('No session found, but cookies cleared');
      return res.json({ success: true });
    }

    (req as any).session.destroy((err: any) => {
      if (err) {
        console.error('Session destroy error:', err);
        return res.status(500).json({ message: "فشل تسجيل الخروج" });
      }
      console.log('Session destroyed successfully');
      res.json({ success: true });
    });
  });

  app.get('/api/auth/check', (req, res) => {
    const user = (req as any).session?.user;
    if (user) {
      res.json({ authenticated: true, user });
    } else {
      res.json({ authenticated: false });
    }
  });

  app.get('/api/auth/user', async (req: any, res) => {
    try {
      console.log('🔍 [Auth] /api/auth/user called');
      console.log('🔍 [Auth] Cookies:', Object.keys(req.cookies || {}));
      console.log('🔍 [Auth] Session exists:', !!req.session);

      // Set no-cache headers to prevent browser caching
      res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });

      // Check for userId in cookie or session
      const userId = req.userId;
      console.log('🔍 [Auth] UserId found:', userId ? 'Yes' : 'No');

      if (!userId) {
        console.log('❌ [Auth] No userId in cookies or session');
        return res.status(401).json({ message: "Not authenticated" });
      }

      // Get user from database
      console.log('🔍 [Auth] Fetching user from database:', userId);
      const user = await storage.getUser(userId);

      if (!user) {
        console.log('❌ [Auth] User not found in database:', userId);
        // User not found, clear cookies
        const cookieOptions = {
          httpOnly: true,
          secure: true,
          sameSite: 'none' as const,
        };
        res.clearCookie('userId', cookieOptions);
        res.clearCookie('connect.sid', cookieOptions);
        return res.status(404).json({ message: "User not found" });
      }

      console.log('✅ [Auth] User authenticated:', user.email, 'Role:', user.role, 'Country:', user.country);
      res.json({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        country: user.country,
        profileImageUrl: user.profileImageUrl
      });
    } catch (error) {
      console.error("❌ [Auth] Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  app.get('/api/businesses', async (req, res) => {
    try {
      const country = req.query.country as 'jordan';
      if (!country) {
        return res.status(400).json({ message: "Country is required" });
      }
      const businesses = await storage.getBusinessesByCountry(country);
      res.json(businesses);
    } catch (error) {
      console.error("Error fetching businesses:", error);
      res.status(500).json({ message: "Failed to fetch businesses" });
    }
  });

  app.get('/api/businesses/:id', async (req, res) => {
    try {
      const business = await storage.getBusiness(req.params.id);
      if (!business) {
        return res.status(404).json({ message: "Business not found" });
      }
      // also fetch owner basic info and include it in the response
      try {
        const owner = await storage.getUser(business.ownerId as string);
        const ownerInfo = owner
          ? {
              id: owner.id,
              firstName: owner.firstName,
              lastName: owner.lastName,
              profileImageUrl: owner.profileImageUrl,
            }
          : null;
        res.json({ ...business, owner: ownerInfo });
      } catch (err) {
        // if fetching owner fails, still return business
        console.error('Error fetching business owner:', err);
        res.json(business);
      }
    } catch (error) {
      console.error("Error fetching business:", error);
      res.status(500).json({ message: "Failed to fetch business" });
    }
  });

  // Fetch business by name (slug) for public links
  app.get('/api/businesses/slug/:name', async (req, res) => {
    try {
      const name = req.params.name;
      const business = await storage.getBusinessByName(name);
      if (!business) {
        return res.status(404).json({ message: "Business not found" });
      }
      try {
        const owner = await storage.getUser(business.ownerId as string);
        const ownerInfo = owner
          ? {
              id: owner.id,
              firstName: owner.firstName,
              lastName: owner.lastName,
              profileImageUrl: owner.profileImageUrl,
            }
          : null;
        res.json({ ...business, owner: ownerInfo });
      } catch (err) {
        console.error('Error fetching business owner:', err);
        res.json(business);
      }
    } catch (error) {
      console.error("Error fetching business by name:", error);
      res.status(500).json({ message: "Failed to fetch business" });
    }
  });

  app.post('/api/businesses', isAuthenticated, async (req: any, res) => {
    try {
      console.log(`📝 [API] Create business request by user: ${req.userId}`);
      const userId = req.userId;
      const body = { ...req.body };
      if (body.name && typeof body.name === 'string') {
        body.name = slugify(body.name);
      }
      const data = insertBusinessSchema.parse({
        ...body,
        ownerId: userId,
      });

      await storage.updateUserRole(userId, 'subscriber', data.country);
      const business = await storage.createBusiness(data);
      console.log(`✅ [API] Business created successfully: ${business.id}`);
      res.status(201).json(business);
    } catch (error) {
      console.error("❌ [API] Error creating business:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid data", errors: error.errors });
      }
      res.status(500).json({ message: "Failed to create business", error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });

  app.patch('/api/businesses/:id', isAuthenticated, async (req: any, res) => {
    try {
      console.log(`📝 [API] Update business request: ${req.params.id} by user: ${req.userId}`);
      const userId = req.userId;
      const business = await storage.getBusiness(req.params.id);

      if (!business) {
        console.log(`❌ [API] Business not found: ${req.params.id}`);
        return res.status(404).json({ message: "Business not found" });
      }

      const user = await storage.getUser(userId);

      // Check permissions
      if (business.ownerId !== userId) {
        // Admin can edit any business
        if (user?.role !== 'admin') {
          console.log(`❌ [API] Unauthorized update attempt by user: ${userId}`);
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      const updateBody = { ...req.body };
      if (updateBody.name && typeof updateBody.name === 'string') {
        updateBody.name = slugify(updateBody.name);
      }
      const updated = await storage.updateBusiness(req.params.id, updateBody);
      console.log(`✅ [API] Business updated successfully: ${req.params.id}`);
      res.json(updated);
    } catch (error) {
      console.error("❌ [API] Error updating business:", error);
      res.status(500).json({ message: "Failed to update business", error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });

  app.delete('/api/businesses/:id', isAuthenticated, async (req: any, res) => {
    try {
      console.log(`🗑️ [API] Delete business request: ${req.params.id} by user: ${req.userId}`);
      const userId = req.userId;
      const user = await storage.getUser(userId);
      const business = await storage.getBusiness(req.params.id);

      if (!business) {
        console.log(`❌ [API] Business not found: ${req.params.id}`);
        return res.status(404).json({ message: "Business not found" });
      }

      // Check permissions
      if (business.ownerId !== userId) {
        // Admin can delete any business
        if (user?.role !== 'admin') {
          console.log(`❌ [API] Unauthorized delete attempt by user: ${userId}`);
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      const result = await storage.deleteBusiness(req.params.id);
      console.log(`✅ [API] Business deleted successfully: ${req.params.id}`);
      res.json({ success: true, message: "تم حذف النشاط بنجاح" });
    } catch (error) {
      console.error("❌ [API] Error deleting business:", error);
      res.status(500).json({ message: "Failed to delete business", error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });

  app.get('/api/my-business', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const businesses = await storage.getBusinessesByOwner(userId);
      res.json(businesses[0] || null);
    } catch (error) {
      console.error("Error fetching my business:", error);
      res.status(500).json({ message: "Failed to fetch business" });
    }
  });

  app.get('/api/my-businesses', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const businesses = await storage.getBusinessesByOwner(userId);
      res.json(businesses);
    } catch (error) {
      console.error("Error fetching my businesses:", error);
      res.status(500).json({ message: "Failed to fetch businesses" });
    }
  });

  app.get('/api/products', async (req, res) => {
    try {
      const businessId = req.query.businessId as string;
      if (!businessId) {
        return res.status(400).json({ message: "Business ID is required" });
      }
      const products = await storage.getProductsByBusiness(businessId);
      res.json(products);
    } catch (error) {
      console.error("Error fetching products:", error);
      res.status(500).json({ message: "Failed to fetch products" });
    }
  });

  app.get('/api/products/:id', async (req, res) => {
    try {
      const product = await storage.getProduct(req.params.id);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json(product);
    } catch (error) {
      console.error("Error fetching product:", error);
      res.status(500).json({ message: "Failed to fetch product" });
    }
  });

  app.post('/api/products', isAuthenticated, async (req: any, res) => {
    try {
      console.log('📦 [API] ========== CREATE PRODUCT REQUEST ==========');
      const userId = req.userId;
      const { businessId, ...productData } = req.body;

      console.log('📦 [API] User ID:', userId);
      console.log('📦 [API] Business ID:', businessId);
      console.log('📦 [API] Product data:', JSON.stringify(productData, null, 2));

      const business = await storage.getBusiness(businessId);
      if (!business) {
        console.log('❌ [API] Business not found:', businessId);
        return res.status(404).json({ message: "Business not found" });
      }

      console.log('✅ [API] Business found:', business.nameAr || business.name);

      if (business.ownerId !== userId) {
        const user = await storage.getUser(userId);
        if (user?.role !== 'admin') {
          console.log('❌ [API] Unauthorized: User is not owner or admin');
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      console.log('✅ [API] Authorization passed');

      // Clean up empty strings before parsing
      const cleanedData = { ...productData, businessId };
      if (cleanedData.categoryId === "") {
        delete cleanedData.categoryId;
      }

      console.log('📦 [API] Cleaned data:', JSON.stringify(cleanedData, null, 2));
      console.log('📦 [API] Parsing with schema...');

      const data = insertProductSchema.parse(cleanedData);

      console.log('✅ [API] Schema validation passed');
      console.log('📦 [API] Calling storage.createProduct...');

      const product = await storage.createProduct(data);

      console.log('✅ [API] Product created successfully!');
      console.log('✅ [API] Product ID:', product.id);
      console.log('📦 [API] ========== CREATE PRODUCT SUCCESS ==========');

      res.status(201).json(product);
    } catch (error) {
      console.error('❌ [API] ========== CREATE PRODUCT FAILED ==========');
      console.error('❌ [API] Error creating product:', error);
      console.error('❌ [API] Error type:', error?.constructor?.name);
      console.error('❌ [API] Error message:', error instanceof Error ? error.message : 'Unknown error');
      console.error('❌ [API] Stack trace:', error instanceof Error ? error.stack : 'No stack trace');

      if (error instanceof z.ZodError) {
        console.error('❌ [API] Validation errors:', JSON.stringify(error.errors, null, 2));
        return res.status(400).json({ message: "Invalid data", errors: error.errors });
      }

      res.status(500).json({
        message: "Failed to create product",
        error: error instanceof Error ? error.message : 'Unknown error',
        details: process.env.NODE_ENV === 'development' ? (error instanceof Error ? error.stack : String(error)) : undefined
      });
    }
  });

  app.patch('/api/products/:id', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const product = await storage.getProduct(req.params.id);

      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }

      const business = await storage.getBusiness(product.businessId);
      if (business?.ownerId !== userId) {
        const user = await storage.getUser(userId);
        if (user?.role !== 'admin') {
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      const updated = await storage.updateProduct(req.params.id, req.body);
      res.json(updated);
    } catch (error) {
      console.error("Error updating product:", error);
      res.status(500).json({ message: "Failed to update product" });
    }
  });

  app.delete('/api/products/:id', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const product = await storage.getProduct(req.params.id);

      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }

      const business = await storage.getBusiness(product.businessId);
      if (business?.ownerId !== userId) {
        const user = await storage.getUser(userId);
        if (user?.role !== 'admin') {
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      await storage.deleteProduct(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting product:", error);
      res.status(500).json({ message: "Failed to delete product" });
    }
  });

  app.get('/api/categories', async (req, res) => {
    try {
      const businessId = req.query.businessId as string;
      if (!businessId) {
        return res.status(400).json({ message: "Business ID is required" });
      }
      const categories = await storage.getCategoriesByBusiness(businessId);
      res.json(categories);
    } catch (error) {
      console.error("Error fetching categories:", error);
      res.status(500).json({ message: "Failed to fetch categories" });
    }
  });

  app.post('/api/categories', isAuthenticated, async (req: any, res) => {
    try {
      console.log('📁 [API] ========== CREATE CATEGORY REQUEST ==========');
      const userId = req.userId;
      const { businessId, ...categoryData } = req.body;

      console.log('📁 [API] User ID:', userId);
      console.log('📁 [API] Business ID:', businessId);
      console.log('📁 [API] Category data:', JSON.stringify(categoryData, null, 2));

      const business = await storage.getBusiness(businessId);
      if (!business) {
        console.log('❌ [API] Business not found:', businessId);
        return res.status(404).json({ message: "Business not found" });
      }

      console.log('✅ [API] Business found:', business.nameAr || business.name);

      if (business.ownerId !== userId) {
        const user = await storage.getUser(userId);
        if (user?.role !== 'admin') {
          console.log('❌ [API] Unauthorized: User is not owner or admin');
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      console.log('✅ [API] Authorization passed');
      console.log('📁 [API] Parsing with schema...');

      const data = insertCategorySchema.parse({ ...categoryData, businessId });

      console.log('✅ [API] Schema validation passed');
      console.log('📁 [API] Calling storage.createCategory...');

      const category = await storage.createCategory(data);

      console.log('✅ [API] Category created successfully!');
      console.log('✅ [API] Category ID:', category.id);
      console.log('📁 [API] ========== CREATE CATEGORY SUCCESS ==========');

      res.status(201).json(category);
    } catch (error) {
      console.error('❌ [API] ========== CREATE CATEGORY FAILED ==========');
      console.error('❌ [API] Error creating category:', error);
      console.error('❌ [API] Error type:', error?.constructor?.name);
      console.error('❌ [API] Error message:', error instanceof Error ? error.message : 'Unknown error');
      console.error('❌ [API] Stack trace:', error instanceof Error ? error.stack : 'No stack trace');

      if (error instanceof z.ZodError) {
        console.error('❌ [API] Validation errors:', JSON.stringify(error.errors, null, 2));
        return res.status(400).json({ message: "Invalid data", errors: error.errors });
      }

      res.status(500).json({
        message: "Failed to create category",
        error: error instanceof Error ? error.message : 'Unknown error',
        details: process.env.NODE_ENV === 'development' ? (error instanceof Error ? error.stack : String(error)) : undefined
      });
    }
  });

  app.delete('/api/categories/:id', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const category = await storage.getCategory(req.params.id);

      if (!category) {
        return res.status(404).json({ message: "Category not found" });
      }

      const business = await storage.getBusiness(category.businessId);
      if (business?.ownerId !== userId) {
        const user = await storage.getUser(userId);
        if (user?.role !== 'admin') {
          return res.status(403).json({ message: "Not authorized" });
        }
      }

      await storage.deleteCategory(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting category:", error);
      res.status(500).json({ message: "Failed to delete category" });
    }
  });

  app.get('/api/admin/businesses', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const user = await storage.getUser(userId);

      if (user?.role !== 'admin') {
        console.log('❌ Unauthorized access attempt to /api/admin/businesses by user:', userId);
        return res.status(403).json({ message: "Not authorized" });
      }

      const country = req.query.country as 'jordan';
      if (!country) {
        console.log('❌ Missing country parameter in /api/admin/businesses');
        return res.status(400).json({ message: "Country is required" });
      }

      console.log(`🏢 [Admin] Fetching businesses for country: ${country} by admin: ${user.email}`);
      const businesses = await storage.getBusinessesByCountry(country);
      console.log(`✅ [Admin] Found ${businesses.length} businesses for ${country}`);
      if (businesses.length > 0) {
        console.log(`📊 [Admin] Sample business:`, { id: businesses[0].id, name: businesses[0].name, country: businesses[0].country });
      } else {
        console.warn(`⚠️ [Admin] No businesses found for ${country}`);
      }
      res.json(businesses);
    } catch (error) {
      console.error("❌ Error fetching admin businesses:", error);
      res.status(500).json({ message: "Failed to fetch businesses" });
    }
  });

  app.get('/api/admin/subscribers', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const user = await storage.getUser(userId);

      if (user?.role !== 'admin') {
        console.log('❌ Unauthorized access attempt to /api/admin/subscribers by user:', userId);
        return res.status(403).json({ message: "Not authorized" });
      }

      const country = req.query.country as 'jordan';
      if (!country) {
        console.log('❌ Missing country parameter in /api/admin/subscribers');
        return res.status(400).json({ message: "Country is required" });
      }

      console.log(`👥 [Admin] Fetching all users for country: ${country} by admin: ${user.email}`);
      const subscribers = await storage.getUsersByCountry(country);
      console.log(`✅ [Admin] Found ${subscribers.length} users for ${country}`);

      // Log breakdown by role
      const roleBreakdown = {
        admin: subscribers.filter(u => u.role === 'admin').length,
        subscriber: subscribers.filter(u => u.role === 'subscriber').length,
      };
      console.log(`📊 [Admin] Role breakdown for ${country}:`, roleBreakdown);

      if (subscribers.length > 0) {
        console.log(`📊 [Admin] Sample user:`, { id: subscribers[0].id, email: subscribers[0].email, role: subscribers[0].role, country: subscribers[0].country });
      } else {
        console.warn(`⚠️ [Admin] No users found for ${country}`);
      }
      res.json(subscribers);
    } catch (error) {
      console.error("❌ Error fetching subscribers:", error);
      res.status(500).json({ message: "Failed to fetch subscribers" });
    }
  });

  app.patch('/api/admin/users/:id/role', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.userId;
      const user = await storage.getUser(userId);

      if (user?.role !== 'admin') {
        return res.status(403).json({ message: "Not authorized" });
      }

      const { role, country } = req.body;
      const updated = await storage.updateUserRole(req.params.id, role, country);
      res.json(updated);
    } catch (error) {
      console.error("Error updating user role:", error);
      res.status(500).json({ message: "Failed to update user role" });
    }
  });

  // Delete user by admin
  app.delete('/api/admin/users/:userId', isAuthenticated, async (req: any, res) => {
    try {
      const adminId = req.userId;
      const admin = await storage.getUser(adminId);

      if (admin?.role !== 'admin') {
        return res.status(403).json({ message: "Not authorized" });
      }

      const { userId } = req.params;

      // Prevent admin from deleting themselves
      if (userId === adminId) {
        return res.status(400).json({ message: "لا يمكنك حذف حسابك الخاص" });
      }

      // Get user businesses before deleting
      const userBusinesses = await storage.getBusinessesByOwner(userId);

      // Delete all user's businesses
      for (const business of userBusinesses) {
        await storage.deleteBusiness(business.id);
      }

      // Delete user from database
      const result = await db.delete(users).where(eq(users.id, userId)).returning();

      if (result.length === 0) {
        return res.status(404).json({ message: "المستخدم غير موجود" });
      }

      res.json({ success: true, message: "تم حذف المستخدم بنجاح" });
    } catch (error) {
      console.error("Error deleting user:", error);
      res.status(500).json({ message: "فشل حذف المستخدم" });
    }
  });

  // Create subscriber by admin
  app.post('/api/admin/create-subscriber', isAuthenticated, async (req: any, res) => {
    try {
      const adminId = req.userId;
      const admin = await storage.getUser(adminId);

      if (admin?.role !== 'admin') {
        return res.status(403).json({ message: "Not authorized" });
      }

      const { email, password, firstName, lastName, country } = req.body;

      if (!email || !password) {
        return res.status(400).json({ message: "البريد الإلكتروني وكلمة المرور مطلوبان" });
      }

      // Check if user already exists
      const existingUser = await storage.getUserByEmail(email);
      if (existingUser) {
        return res.status(400).json({ message: "المستخدم موجود بالفعل بهذا البريد الإلكتروني" });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(password, 10);

      // Create subscriber
      const newUser = await storage.upsertUser({
        id: email,
        email,
        password: hashedPassword,
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        role: "subscriber",
        country: country || "jordan",
      });

      res.json({
        success: true,
        user: {
          id: newUser.id,
          email: newUser.email,
          firstName: newUser.firstName,
          lastName: newUser.lastName,
          role: newUser.role,
          country: newUser.country,
        }
      });
    } catch (error) {
      console.error("Error creating subscriber:", error);
      res.status(500).json({ message: "فشل إنشاء الحساب" });
    }
  });

  // Update subscriber information
  app.patch('/api/admin/update-subscriber/:userId', isAuthenticated, async (req: any, res) => {
    try {
      const adminId = req.userId;
      const admin = await storage.getUser(adminId);

      if (admin?.role !== 'admin') {
        return res.status(403).json({ message: "غير الأردنح - المدير العام فقط" });
      }

      const { userId } = req.params;
      const { firstName, lastName, email, country } = req.body;

      const targetUser = await storage.getUser(userId);
      if (!targetUser) {
        return res.status(404).json({ message: "المستخدم غير موجود" });
      }

      // Check if email is being changed and if it's already taken
      if (email && email !== targetUser.email) {
        const existingUser = await storage.getUserByEmail(email);
        if (existingUser && existingUser.id !== userId) {
          return res.status(400).json({ message: "البريد الإلكتروني مستخدم بالفعل" });
        }
      }

      const updated = await storage.updateUser(req.params.userId, {
        firstName,
        lastName,
        email,
        country,
      });

      res.json({
        success: true,
        user: updated
      });
    } catch (error) {
      console.error("Error updating subscriber:", error);
      res.status(500).json({ message: "فشل تحديث البيانات" });
    }
  });

  // Contact form endpoint
  app.post('/api/contact', async (req, res) => {
    try {
      const { name, email, subject, message } = req.body;

      // Validate input
      if (!name || !email || !subject || !message) {
        return res.status(400).json({
          success: false,
          message: "جميع الحقول مطلوبة"
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({
          success: false,
          message: "البريد الإلكتروني غير صحيح"
        });
      }

      // Import email service
      const { sendContactEmail } = await import('./email');

      // Send email
      const emailSent = await sendContactEmail({
        name,
        email,
        subject,
        message,
      });

      if (emailSent) {
        res.json({
          success: true,
          message: "تم إرسال رسالتك بنجاح. سنتواصل معك قريباً."
        });
      } else {
        res.status(500).json({
          success: false,
          message: "حدث خطأ أثناء إرسال الرسالة. يرجى المحاولة مرة أخرى."
        });
      }
    } catch (error) {
      console.error("Contact form error:", error);
      res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء إرسال الرسالة"
      });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}

