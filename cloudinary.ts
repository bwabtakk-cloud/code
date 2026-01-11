import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import { Readable } from 'stream';

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Configure Multer to use memory storage
const storage = multer.memoryStorage();

export const upload = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('يجب أن يكون الملف صورة'));
    }
  },
});

// Helper function to upload buffer to Cloudinary
export async function uploadToCloudinary(buffer: Buffer, folder: string = 'digital-gateway'): Promise<string> {
  return new Promise((resolve, reject) => {
    console.log(`🔄 [Cloudinary] Starting upload to folder: ${folder}`);
    
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: folder,
        transformation: [{ width: 1200, height: 1200, crop: 'limit', quality: 'auto' }],
      },
      (error, result) => {
        if (error) {
          console.error('❌ [Cloudinary] Upload error:', error);
          reject(new Error(`فشل رفع الصورة: ${error.message}`));
        } else if (!result) {
          console.error('❌ [Cloudinary] No result from upload');
          reject(new Error('فشل رفع الصورة: لا توجد نتيجة'));
        } else {
          console.log(`✅ [Cloudinary] Upload successful: ${result.secure_url}`);
          resolve(result.secure_url);
        }
      }
    );

    try {
      const readableStream = Readable.from(buffer);
      readableStream.pipe(uploadStream);
    } catch (error) {
      console.error('❌ [Cloudinary] Stream error:', error);
      reject(new Error(`فشل رفع الصورة: خطأ في المعالجة`));
    }
  });
}

export default cloudinary;

