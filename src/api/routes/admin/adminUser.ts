import Container from 'typedi';
import { Server } from 'socket.io';
import { Router, Request, Response } from 'express';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User from '../../../models/User';
import AdminRole from '../../../models/AdminRole';
import { ResponseWrapper } from '../../responseWrapper';
import { isMasterSuperAdminEmail } from '../../../constants/adminAccounts';
import { validateStrongAdminPassword } from '../../../utils/passwordPolicy';

export default (router: Router) => {
  const adminUserRouter = Router();

  // Mount at both /adminUser and /adminUsers
  router.use('/adminUser', adminUserRouter);
  router.use('/adminUsers', adminUserRouter);

  /**
   * Helper to format admin user for response
   */
  const formatAdminUser = (user: any) => {
    const roleObj = user.adminRoleId && typeof user.adminRoleId === 'object' ? user.adminRoleId : null;
    return {
      _id: user._id,
      id: user._id,
      userId: user.userId,
      name: user.name || `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Staff Member',
      firstName: user.firstName || (user.name ? user.name.split(' ')[0] : ''),
      lastName: user.lastName || (user.name ? user.name.split(' ').slice(1).join(' ') : ''),
      email: user.email,
      mobile: user.mobile,
      phoneExt: user.phoneExt,
      userRole: user.userRole,
      adminRoleId: roleObj?._id || user.adminRoleId,
      roleId: roleObj?._id || user.adminRoleId,
      role: roleObj
        ? {
          id: roleObj._id,
          _id: roleObj._id,
          name: roleObj.name,
          description: roleObj.description,
        }
        : null,
      isActive: !(user.isBlocked === true || user.isActive === false || user.status === 'inactive' || user.status === 'disabled' || user.status === 'suspended'),
      status: (user.isBlocked === true || user.isActive === false || user.status === 'inactive' || user.status === 'disabled' || user.status === 'suspended') ? 'inactive' : 'active',
      profileImage: user.profileImage,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  };

  /**
   * Helper to check if the caller is a Super Admin or authorized staff manager
   */
  const isCallerSuperAdmin = async (userId?: string): Promise<boolean> => {
    if (!userId) return false;
    const caller = await User.findById(userId).populate('adminRoleId').lean();
    if (!caller || caller.userRole !== 'admin') return false;

    const callerEmail = (caller.email || '').trim().toLowerCase();
    if (isMasterSuperAdminEmail(callerEmail)) {
      return true;
    }

    // Root admin accounts with userRole 'admin' and no restricted role are Super Admins
    if (!caller.adminRoleId) {
      return true;
    }

    const roleName = ((caller.adminRoleId as any)?.name || '')
      .trim()
      .toUpperCase()
      .replace(/[\s_-]+/g, '');
    if ((caller.adminRoleId as any)?.isSuperAdmin === true || roleName === 'SUPERADMIN' || roleName.includes('ADMIN')) {
      return true;
    }

    const permissions: any[] = (caller.adminRoleId as any)?.permissions || [];
    const hasStaffPerm = permissions.some(
      (p: any) =>
        p.enabled === true &&
        (p.moduleName === 'Admin Users & Staff' || p.moduleName === 'Roles & Permissions')
    );
    return hasStaffPerm;
  };

  /**
   * @swagger
   * /admin/adminUser/get:
   *   post:
   *     summary: Get paginated list of sub-admin staff users
   *     tags: [Admin - Staff Users]
   */
  const getAdminUsersHandler = async (req: Request, res: Response) => {
    try {
      const page = parseInt((req.body.page || req.query.page || 1).toString(), 10);
      const limit = parseInt((req.body.limit || req.query.limit || 10).toString(), 10);
      const search = (req.body.search || req.body.email || req.body.firstName || req.query.search || '')
        .toString()
        .trim();
      const roleId = req.body.roleId || req.body.adminRoleId || req.query.roleId;

      const query: any = { userRole: 'admin' };

      if (roleId && roleId !== 'all') {
        query.adminRoleId = roleId;
      }

      if (search) {
        query.$or = [
          { name: new RegExp(search, 'i') },
          { email: new RegExp(search, 'i') },
          { mobile: new RegExp(search, 'i') },
        ];
      }

      const skip = (page - 1) * limit;

      const [users, total] = await Promise.all([
        User.find(query)
          .populate('adminRoleId')
          .populate('profileImage')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        User.countDocuments(query),
      ]);

      const formattedUsers = users.map(formatAdminUser);

      return ResponseWrapper.success(
        res,
        {
          users: formattedUsers,
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit) || 1,
          },
        },
        'Admin users fetched successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  adminUserRouter.post('/get', getAdminUsersHandler);
  adminUserRouter.get('/get', getAdminUsersHandler);
  adminUserRouter.get('/', getAdminUsersHandler);

  /**
   * @swagger
   * /admin/adminUser/create:
   *   post:
   *     summary: Create a new sub-admin staff account
   *     tags: [Admin - Staff Users]
   */
  const createAdminUserHandler = async (req: Request, res: Response) => {
    try {
      const { firstName, lastName, name, email, mobile, phoneExt, password, roleId, adminRoleId, isActive, status } =
        req.body;

      if (!email || !email.trim()) {
        return ResponseWrapper.error(res, new Error('Email is required'), 400);
      }

      const passwordError = validateStrongAdminPassword(password || '');
      if (passwordError) {
        return ResponseWrapper.error(res, new Error(passwordError), 400);
      }

      const cleanedEmail = email.trim().toLowerCase();
      const existing = await User.findOne({ email: cleanedEmail });
      if (existing) {
        return ResponseWrapper.error(res, new Error(`User with email "${cleanedEmail}" already exists`), 400);
      }

      const callerSuperAdmin = await isCallerSuperAdmin(req.user?.id);

      let targetRoleId = roleId || adminRoleId;
      if (targetRoleId) {
        if (!callerSuperAdmin) {
          return ResponseWrapper.error(res, new Error('Only Super Admin can assign staff roles'), 403);
        }
        const role = await AdminRole.findById(targetRoleId);
        if (!role) {
          return ResponseWrapper.error(res, new Error('Specified admin role was not found'), 404);
        }
      } else {
        const defaultRole = await AdminRole.findOne({ name: 'SUPER_ADMIN' }) || await AdminRole.findOne({ isActive: true });
        if (defaultRole) {
          targetRoleId = defaultRole._id;
        }
      }

      const hashedPassword = await bcrypt.hash(password, 12);
      const fullName = (name || ((firstName || '') + ' ' + (lastName || '')).trim()).trim() || cleanedEmail.split('@')[0];
      const isBlockedVal = isActive === false || status === 'inactive' || status === 'disabled' || status === 'suspended';
      const isActiveVal = !isBlockedVal;
      const statusVal = isBlockedVal ? 'inactive' : 'active';

      const user = await User.create({
        userRole: 'admin',
        name: fullName,
        firstName: firstName ? firstName.trim() : (fullName.split(' ')[0] || ''),
        lastName: lastName ? lastName.trim() : (fullName.split(' ').slice(1).join(' ') || ''),
        email: cleanedEmail,
        mobile: mobile ? mobile.trim() : undefined,
        phoneExt: phoneExt ? phoneExt.trim() : undefined,
        whatsapp: mobile ? mobile.trim() : undefined,
        password: hashedPassword,
        adminRoleId: targetRoleId || undefined,
        isBlocked: isBlockedVal,
        isActive: isActiveVal,
        status: statusVal,
      });

      const populatedUser = await User.findById(user._id).populate('adminRoleId').lean();

      return ResponseWrapper.success(res, formatAdminUser(populatedUser), 'Admin user created successfully', 201);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  adminUserRouter.post('/create', createAdminUserHandler);
  adminUserRouter.post('/', createAdminUserHandler);

  /**
   * @swagger
   * /admin/adminUser/update:
   *   put:
   *     summary: Update an existing sub-admin staff account
   *     tags: [Admin - Staff Users]
   */
  const updateAdminUserHandler = async (req: Request, res: Response) => {
    try {
      const userId = req.params.id || req.body.id || req.body.userId || req.body._id;

      if (!userId) {
        return ResponseWrapper.error(res, new Error('User ID is required for update'), 400);
      }

      const user = await User.findById(userId);
      if (!user) {
        return ResponseWrapper.error(res, new Error('Admin user not found'), 404);
      }

      const { firstName, lastName, name, email, mobile, password, roleId, adminRoleId, isActive, status } =
        req.body;

      const updateData: any = {};

      if (email && email.trim()) {
        const cleanedEmail = email.trim().toLowerCase();
        if (cleanedEmail !== user.email?.toLowerCase()) {
          const duplicate = await User.findOne({ _id: { $ne: user._id }, email: cleanedEmail });
          if (duplicate) {
            return ResponseWrapper.error(res, new Error(`Email "${cleanedEmail}" is already taken`), 400);
          }
        }
        updateData.email = cleanedEmail;
      }

      if (name || firstName || lastName) {
        updateData.name = (name || `${firstName || ''} ${lastName || ''}`).trim();
      }

      if (mobile !== undefined) {
        updateData.mobile = mobile ? mobile.trim() : undefined;
      }

      if (password && password.trim().length >= 6) {
        updateData.password = await bcrypt.hash(password.trim(), 10);
      }

      const targetRoleId = roleId !== undefined ? roleId : adminRoleId;
      if (targetRoleId !== undefined) {
        const currentRoleStr = user.adminRoleId ? String(user.adminRoleId) : '';
        const targetRoleStr =
          targetRoleId && typeof targetRoleId === 'string' && targetRoleId !== '[object Object]'
            ? String(targetRoleId)
            : (typeof targetRoleId === 'object' && targetRoleId ? String((targetRoleId as any)._id || (targetRoleId as any).id || '') : '');

        if (targetRoleStr && currentRoleStr !== targetRoleStr) {
          const callerSuperAdmin = await isCallerSuperAdmin(req.user?.id);
          if (!callerSuperAdmin) {
            return ResponseWrapper.error(res, new Error('Only Super Admin can assign or change staff roles'), 403);
          }
        }

        if (targetRoleStr && mongoose.Types.ObjectId.isValid(targetRoleStr)) {
          const role = await AdminRole.findById(targetRoleStr);
          if (role) {
            updateData.adminRoleId = role._id;
          }
        } else if (targetRoleStr === '' || targetRoleId === null) {
          updateData.adminRoleId = null;
        }
      }

      if (isActive !== undefined) {
        const active = typeof isActive === 'boolean' ? isActive : String(isActive).toLowerCase() === 'true' || String(isActive) === '1';
        updateData.isBlocked = !active;
        updateData.isActive = active;
        updateData.status = active ? 'active' : 'inactive';
      } else if (status !== undefined) {
        const s = String(status).toLowerCase();
        const active = s === 'active' || s === 'enabled' || s === '1' || s === 'true';
        updateData.isBlocked = !active;
        updateData.isActive = active;
        updateData.status = active ? 'active' : 'inactive';
      }

      const updatedUser = await User.findByIdAndUpdate(userId, updateData, { new: true })
        .populate('adminRoleId')
        .lean();

      // If user was disabled or blocked, notify active sessions via socket to trigger instant auto-logout
      if (updateData.isBlocked === true) {
        try {
          const io = Container.get<Server>('socket');
          if (io) {
            io.to(`user_${userId}`).emit('account_disabled', {
              message: 'ACCOUNT_DISABLED: Your administrator staff account has been deactivated or disabled by administrator.',
              reason: 'Your account has been deactivated by administrator',
            });
            io.to(`user_${userId}`).emit('admin_account_disabled', {
              message: 'ACCOUNT_DISABLED: Your administrator staff account has been deactivated or disabled by administrator.',
              reason: 'Your account has been deactivated by administrator',
            });
          }
        } catch (_) { }
      }

      return ResponseWrapper.success(res, formatAdminUser(updatedUser), 'Admin user updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  adminUserRouter.put('/update', updateAdminUserHandler);
  adminUserRouter.put('/:id', updateAdminUserHandler);

  /**
   * @swagger
   * /admin/adminUser/delete/{id}:
   *   delete:
   *     summary: Delete a sub-admin staff user
   *     tags: [Admin - Staff Users]
   */
  const deleteAdminUserHandler = async (req: Request, res: Response) => {
    try {
      const userId = req.params.id || req.body.id || req.query.id;

      if (!userId) {
        return ResponseWrapper.error(res, new Error('User ID is required for deletion'), 400);
      }

      const currentAdminId = req.user?.id;
      if (String(currentAdminId) === String(userId)) {
        return ResponseWrapper.error(res, new Error('You cannot delete your own admin account'), 400);
      }

      const user = await User.findById(userId);
      if (!user) {
        return ResponseWrapper.error(res, new Error('User not found'), 404);
      }

      if (isMasterSuperAdminEmail(user.email)) {
        return ResponseWrapper.error(res, new Error('Primary system administrator accounts cannot be deleted'), 403);
      }

      try {
        const io = Container.get<Server>('socket');
        if (io) {
          io.to(`user_${userId}`).emit('account_disabled', {
            message: 'ACCOUNT_DISABLED: Your administrator staff account has been deleted by administrator.',
            reason: 'Account deleted',
          });
        }
      } catch (_) { }

      await User.findByIdAndDelete(userId);
      return ResponseWrapper.success(res, { message: 'Admin user deleted successfully' }, 'Admin user deleted successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  /**
   * @swagger
   * /admin/adminUser/password:
   *   put:
   *     summary: Reset password for any sub-admin staff user from admin panel
   *     tags: [Admin - Staff Users]
   */
  const resetStaffPasswordHandler = async (req: Request, res: Response) => {
    try {
      const targetUserId = req.params.id || req.body.userId || req.body.id || req.body._id;
      const { newPassword, password } = req.body;
      const passToSet = (newPassword || password || '').trim();

      if (!targetUserId) {
        return ResponseWrapper.error(res, new Error('Staff User ID is required'), 400);
      }
      const passwordError = validateStrongAdminPassword(passToSet);
      if (passwordError) {
        return ResponseWrapper.error(res, new Error(passwordError), 400);
      }

      const targetUser = await User.findById(targetUserId).populate('adminRoleId');
      if (!targetUser) {
        return ResponseWrapper.error(res, new Error('Staff user not found'), 404);
      }

      const callerSuperAdmin = await isCallerSuperAdmin(req.user?.id);
      const isTargetPrimaryAdmin = isMasterSuperAdminEmail(targetUser.email);

      if (isTargetPrimaryAdmin && !callerSuperAdmin) {
        return ResponseWrapper.error(res, new Error('Only Super Admin can reset Primary Administrator passwords'), 403);
      }

      targetUser.password = await bcrypt.hash(passToSet, 12);
      targetUser.currentAuthToken = undefined;
      await targetUser.save();

      return ResponseWrapper.success(
        res,
        { message: 'Staff user password updated successfully' },
        'Staff user password updated successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  adminUserRouter.put('/password', resetStaffPasswordHandler);
  adminUserRouter.post('/password', resetStaffPasswordHandler);
  adminUserRouter.put('/:id/password', resetStaffPasswordHandler);
  adminUserRouter.post('/:id/password', resetStaffPasswordHandler);
  adminUserRouter.post('/reset-password', resetStaffPasswordHandler);
  adminUserRouter.put('/reset-password', resetStaffPasswordHandler);

  adminUserRouter.delete('/delete/:id', deleteAdminUserHandler);
  adminUserRouter.delete('/delete', deleteAdminUserHandler);
  adminUserRouter.delete('/:id', deleteAdminUserHandler);
  adminUserRouter.delete('/', deleteAdminUserHandler);
};
